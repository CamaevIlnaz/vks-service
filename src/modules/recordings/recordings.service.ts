import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Readable } from 'node:stream';
import {
  ConferenceStatus,
  Prisma,
  RecordingSource,
  RecordingStatus,
  UserStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { isMeetingInstant } from '../meetings/meeting-time.js';
import {
  getAvailabilityError,
  isAllowedByList,
  type RoomJoinTarget,
} from '../rooms/room-access.js';
import { RoomAccessService } from '../rooms/room-access.service.js';
import { CreateRecordingShareDto } from './dto/create-recording-share.dto.js';
import { CreateRecordingDto } from './dto/create-recording.dto.js';
import { RecordingListQueryDto } from './dto/recording-list-query.dto.js';
import {
  RecordingShareDto,
  RecordingShareListDto,
} from './dto/recording-share.dto.js';
import {
  RecordingDto,
  RecordingListDto,
  type RecordingView,
} from './dto/recording.dto.js';
import { UpdateRecordingDto } from './dto/update-recording.dto.js';
import {
  RecordingFileRejectedError,
  contentDisposition,
  parseByteRange,
  parseRecordingMime,
} from './recording-file.js';
import {
  RECORDING_DURATION_MAX_SECONDS,
  RECORDING_EXTENSION,
  UUID_PATTERN,
  formatByteLimit,
  isRecordingMime,
  type RecordingMimeType,
  type RecordingScope,
} from './recording.constants.js';
import { EgressRecordingsService } from './egress-recordings.service.js';
import { StorageService, type SavedRecordingFile } from './storage.service.js';

const recordingUserSelect = {
  id: true,
  name: true,
  email: true,
  avatarUrl: true,
} satisfies Prisma.UserSelect;

const SHARE_FORBIDDEN =
  'Делиться записью может её создатель или владелец комнаты';

type RecordingDb = Prisma.TransactionClient | PrismaService;

export type OpenedRecording =
  | {
      kind: 'stream';
      statusCode: 200 | 206;
      stream: Readable;
      headers: Record<string, string>;
    }
  | { kind: 'unsatisfiable'; fileSize: number };

/**
 * Записи принадлежат комнате. Доступ к файлу проверяется на каждый запрос
 * и не даёт права войти в комнату. Гость сюда не попадает: нужен access token.
 */
@Injectable()
export class RecordingsService {
  private readonly logger = new Logger(RecordingsService.name);
  private readonly uploads = new Set<string>();
  private readonly maxBytes: number;
  private readonly uploadTtlMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly roomAccess: RoomAccessService,
    private readonly storage: StorageService,
    @Inject(forwardRef(() => EgressRecordingsService))
    private readonly egress: EgressRecordingsService,
    configService: ConfigService,
  ) {
    this.maxBytes = configService.getOrThrow<number>('recordings.maxBytes');
    this.uploadTtlMs = configService.getOrThrow<number>(
      'recordings.uploadTtlMs',
    );
  }

  async list(
    userId: number,
    query: RecordingListQueryDto,
  ): Promise<RecordingListDto> {
    const now = new Date();
    const from = query.from ? this.instant(query.from) : undefined;
    const to = query.to ? this.instant(query.to) : undefined;

    if (from && to && to.getTime() <= from.getTime()) {
      throw new BadRequestException('to должен быть позже from');
    }

    const where = this.visibleWhere(userId, query, now, from, to);
    const rows = await this.prisma.roomRecording.findMany({
      where,
      include: this.includeFor(userId, now),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);

    return {
      items: page.map((recording) =>
        RecordingDto.fromEntity(recording, userId),
      ),
      nextCursor: hasMore && last ? encodeCursor(last) : null,
    };
  }

  async getOne(userId: number, id: string): Promise<RecordingDto> {
    return RecordingDto.fromEntity(
      await this.requireVisible(userId, id),
      userId,
    );
  }

  async create(userId: number, dto: CreateRecordingDto): Promise<RecordingDto> {
    if (dto.source === 'LIVEKIT_EGRESS') {
      return this.egress.start(userId, dto);
    }

    const mimeType = dto.mimeType;

    if (!mimeType) {
      throw new BadRequestException(
        'mimeType должен быть video/webm или video/mp4',
      );
    }

    const recording = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Room" WHERE "id" = ${dto.roomId}::uuid FOR UPDATE`;
      const room = await tx.room.findUnique({
        where: { id: dto.roomId },
        select: {
          id: true,
          ownerId: true,
          accessType: true,
          deletedAt: true,
          status: true,
          type: true,
          expiresAt: true,
        },
      });

      if (!room || room.deletedAt) {
        throw new NotFoundException('Комната не найдена');
      }

      await this.assertCanCreate(tx, room, userId);

      return tx.roomRecording.create({
        data: {
          roomId: room.id,
          createdById: userId,
          title: dto.title,
          mimeType,
          status: RecordingStatus.UPLOADING,
          source: RecordingSource.CLIENT,
        },
        include: this.includeFor(userId, new Date()),
      });
    });

    return RecordingDto.fromEntity(recording, userId);
  }

  stop(userId: number, id: string): Promise<RecordingDto> {
    return this.egress.stop(userId, id);
  }

  async update(
    userId: number,
    id: string,
    dto: UpdateRecordingDto,
  ): Promise<RecordingDto> {
    const recording = await this.prisma.$transaction(async (tx) => {
      await this.lockRecording(tx, id);
      const current = await this.findForViewer(tx, userId, id);

      if (!current || !this.canView(current, userId)) {
        throw new NotFoundException('Запись не найдена');
      }

      if (!this.canManage(current, userId)) {
        throw new ForbiddenException(
          'Изменять запись может её создатель или владелец комнаты',
        );
      }

      return tx.roomRecording.update({
        where: { id },
        data: { title: dto.title },
        include: this.includeFor(userId, new Date()),
      });
    });

    return RecordingDto.fromEntity(recording, userId);
  }

  async remove(userId: number, id: string): Promise<void> {
    if (this.uploads.has(id)) {
      throw new ConflictException(
        'Нельзя удалить запись, пока загружается файл',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      if (this.uploads.has(id)) {
        throw new ConflictException(
          'Нельзя удалить запись, пока загружается файл',
        );
      }

      await this.lockRecording(tx, id);
      const recording = await this.findForViewer(tx, userId, id);

      if (!recording || !this.canView(recording, userId)) {
        throw new NotFoundException('Запись не найдена');
      }

      if (!this.canManage(recording, userId)) {
        throw new ForbiddenException(
          'Удалять запись может её создатель или владелец комнаты',
        );
      }

      await tx.recordingShare.deleteMany({ where: { recordingId: id } });
      await tx.roomRecording.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
    });

    await this.egress.onDeleted(id);

    try {
      await this.storage.remove(id);
      await this.prisma.roomRecording.update({
        where: { id },
        data: { storageKey: null },
      });
    } catch (error) {
      this.logger.error(
        `Не удалось удалить файл записи ${id}: ${errorText(error)}`,
      );
    }
  }

  async upload(
    userId: number,
    id: string,
    source: Readable,
    contentType: string | undefined,
    contentLength: number | undefined,
    duration: number,
  ): Promise<RecordingDto> {
    await this.requireUploadTarget(userId, id);

    if (this.uploads.has(id)) {
      throw new ConflictException('Загрузка уже выполняется');
    }

    this.uploads.add(id);
    let started = false;

    try {
      const current = await this.requireUploadTarget(userId, id);
      this.assertDuration(duration);
      this.assertContentLength(contentLength);
      const mimeType = this.assertDeclaredMime(contentType, current.mimeType);
      started = true;
      const saved = await this.storage.save({
        recordingId: id,
        source,
        mimeType,
        expectedSize: contentLength,
      });

      return await this.markReady(userId, id, saved, duration);
    } catch (error) {
      if (started) {
        try {
          await this.failUpload(id);
        } catch (cleanupError) {
          this.logger.error(
            `Не удалось откатить загрузку ${id}: ${errorText(cleanupError)}`,
          );
        }
      }

      throw this.mapUploadError(error);
    } finally {
      this.uploads.delete(id);
    }
  }

  async open(
    userId: number,
    id: string,
    rangeHeader: string | undefined,
    disposition: 'inline' | 'attachment',
  ): Promise<OpenedRecording> {
    const recording = await this.requireVisible(userId, id);

    if (recording.status !== RecordingStatus.READY || !recording.storageKey) {
      throw new ConflictException(notReadyMessage(recording.status));
    }

    if (!isRecordingMime(recording.mimeType)) {
      throw new ConflictException('Файл записи недоступен');
    }

    const { fileSize } = await this.storage.stat(recording.storageKey);

    if (fileSize <= 0) {
      throw new ConflictException('Файл записи недоступен');
    }

    const range = parseByteRange(rangeHeader, fileSize);

    if (range.kind === 'unsatisfiable') {
      return { kind: 'unsatisfiable', fileSize };
    }

    const start = range.kind === 'partial' ? range.start : 0;
    const end = range.kind === 'partial' ? range.end : fileSize - 1;
    const headers: Record<string, string> = {
      'Content-Type': recording.mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(
        disposition,
        recording.title,
        RECORDING_EXTENSION[recording.mimeType],
      ),
    };

    if (range.kind === 'partial') {
      headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`;
    }

    return {
      kind: 'stream',
      statusCode: range.kind === 'partial' ? 206 : 200,
      stream: await this.storage.open(recording.storageKey, start, end),
      headers,
    };
  }

  async listShares(userId: number, id: string): Promise<RecordingShareListDto> {
    await this.requireManager(userId, id, SHARE_FORBIDDEN);
    const now = new Date();
    const shares = await this.prisma.recordingShare.findMany({
      where: {
        recordingId: id,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      include: { user: { select: recordingUserSelect } },
      orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
    });

    return {
      items: shares.map((share) => RecordingShareDto.fromEntity(share)),
    };
  }

  async share(
    userId: number,
    id: string,
    dto: CreateRecordingShareDto,
  ): Promise<RecordingShareDto> {
    const expiresAt = dto.expiresAt ? this.instant(dto.expiresAt) : null;

    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt должен быть в будущем');
    }

    try {
      const share = await this.prisma.$transaction(async (tx) => {
        await this.lockRecording(tx, id);
        const recording = await this.findForViewer(tx, userId, id);

        if (!recording || !this.canView(recording, userId)) {
          throw new NotFoundException('Запись не найдена');
        }

        if (!this.canManage(recording, userId)) {
          throw new ForbiddenException(SHARE_FORBIDDEN);
        }

        if (
          dto.userId === recording.createdById ||
          dto.userId === recording.room.ownerId
        ) {
          throw new ConflictException('Пользователь уже имеет доступ к записи');
        }

        const recipient = await tx.user.findUnique({
          where: { id: dto.userId },
          select: { id: true, status: true },
        });

        if (!recipient) {
          throw new NotFoundException('Пользователь не найден');
        }

        if (recipient.status !== UserStatus.ACTIVE) {
          throw new BadRequestException(
            'Предоставить доступ можно только пользователю с активной учётной записью',
          );
        }

        const existing = await tx.recordingShare.findUnique({
          where: {
            recordingId_userId: { recordingId: id, userId: dto.userId },
          },
        });
        const now = new Date();

        if (
          existing &&
          (existing.expiresAt === null || existing.expiresAt > now)
        ) {
          throw new ConflictException('Пользователь уже имеет доступ к записи');
        }

        if (existing) {
          return tx.recordingShare.update({
            where: { id: existing.id },
            data: { sharedById: userId, expiresAt, createdAt: now },
            include: { user: { select: recordingUserSelect } },
          });
        }

        return tx.recordingShare.create({
          data: {
            recordingId: id,
            userId: dto.userId,
            sharedById: userId,
            expiresAt,
          },
          include: { user: { select: recordingUserSelect } },
        });
      });

      return RecordingShareDto.fromEntity(share);
    } catch (error) {
      throw this.normalizeShareError(error);
    }
  }

  async revoke(
    userId: number,
    id: string,
    targetUserId: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockRecording(tx, id);
      const recording = await this.findForViewer(tx, userId, id);

      if (!recording || !this.canView(recording, userId)) {
        throw new NotFoundException('Запись не найдена');
      }

      if (!this.canManage(recording, userId)) {
        throw new ForbiddenException(SHARE_FORBIDDEN);
      }

      const share = await tx.recordingShare.findUnique({
        where: {
          recordingId_userId: { recordingId: id, userId: targetUserId },
        },
        select: { id: true },
      });

      if (!share) {
        throw new NotFoundException('Доступ не найден');
      }

      await tx.recordingShare.delete({ where: { id: share.id } });
    });
  }

  /** Снимает зависшие загрузки и файлы уже удалённых записей. Планировщик вызывает это раз в час. */
  async cleanupStoredFiles(now = new Date()): Promise<void> {
    const cutoff = new Date(now.getTime() - this.uploadTtlMs);
    const stale = await this.prisma.roomRecording.findMany({
      where: {
        status: RecordingStatus.UPLOADING,
        deletedAt: null,
        createdAt: { lt: cutoff },
      },
      select: { id: true },
      take: 100,
    });

    for (const recording of stale) {
      if (this.uploads.has(recording.id)) {
        continue;
      }

      try {
        await this.storage.remove(recording.id);
        await this.prisma.roomRecording.updateMany({
          where: {
            id: recording.id,
            status: RecordingStatus.UPLOADING,
            deletedAt: null,
          },
          data: {
            status: RecordingStatus.FAILED,
            completedAt: now,
            storageKey: null,
            fileSize: null,
            duration: null,
          },
        });
      } catch (error) {
        this.logger.error(
          `Не удалось закрыть зависшую загрузку ${recording.id}: ${errorText(error)}`,
        );
      }
    }

    const deleted = await this.prisma.roomRecording.findMany({
      where: { deletedAt: { not: null }, storageKey: { not: null } },
      select: { id: true },
      take: 100,
    });

    for (const recording of deleted) {
      if (this.uploads.has(recording.id)) {
        continue;
      }

      try {
        await this.storage.remove(recording.id);
        await this.prisma.roomRecording.updateMany({
          where: { id: recording.id, deletedAt: { not: null } },
          data: { storageKey: null },
        });
      } catch (error) {
        this.logger.error(
          `Не удалось стереть файл удалённой записи ${recording.id}: ${errorText(error)}`,
        );
      }
    }

    await this.storage.removeStaleParts(this.uploadTtlMs);
  }

  private async markReady(
    userId: number,
    id: string,
    saved: SavedRecordingFile,
    duration: number,
  ): Promise<RecordingDto> {
    const recording = await this.prisma.$transaction(async (tx) => {
      await this.lockRecording(tx, id);
      const current = await this.findForViewer(tx, userId, id);

      if (!current || current.deletedAt || current.room.deletedAt) {
        throw new ConflictException('Запись удалена');
      }

      if (current.createdById !== userId) {
        throw new ForbiddenException(
          'Загружать файл может только создатель записи',
        );
      }

      if (current.status !== RecordingStatus.UPLOADING) {
        throw new ConflictException('Файл этой записи уже обработан');
      }

      return tx.roomRecording.update({
        where: { id },
        data: {
          status: RecordingStatus.READY,
          storageKey: saved.storageKey,
          mimeType: saved.mimeType,
          fileSize: saved.fileSize,
          duration,
          completedAt: new Date(),
        },
        include: this.includeFor(userId, new Date()),
      });
    });

    return RecordingDto.fromEntity(recording, userId);
  }

  private async failUpload(id: string): Promise<void> {
    const current = await this.prisma.roomRecording.findUnique({
      where: { id },
      select: { status: true, deletedAt: true },
    });
    const published =
      current?.status === RecordingStatus.READY && current.deletedAt === null;

    if (!published) {
      await this.storage.remove(id);
    }

    if (
      current &&
      current.status === RecordingStatus.UPLOADING &&
      current.deletedAt === null
    ) {
      await this.prisma.roomRecording.updateMany({
        where: {
          id,
          status: RecordingStatus.UPLOADING,
          deletedAt: null,
        },
        data: {
          status: RecordingStatus.FAILED,
          completedAt: new Date(),
          storageKey: null,
          fileSize: null,
          duration: null,
        },
      });
    }
  }

  assertCanView(userId: number, id: string): Promise<RecordingView> {
    return this.requireVisible(userId, id);
  }

  assertCanManage(
    userId: number,
    id: string,
    message: string,
  ): Promise<RecordingView> {
    return this.requireManager(userId, id, message);
  }

  private async requireVisible(
    userId: number,
    id: string,
  ): Promise<RecordingView> {
    const recording = await this.findForViewer(this.prisma, userId, id);

    if (!recording || !this.canView(recording, userId)) {
      throw new NotFoundException('Запись не найдена');
    }

    return recording;
  }

  private async requireManager(
    userId: number,
    id: string,
    message: string,
  ): Promise<RecordingView> {
    const recording = await this.requireVisible(userId, id);

    if (!this.canManage(recording, userId)) {
      throw new ForbiddenException(message);
    }

    return recording;
  }

  private async requireUploadTarget(
    userId: number,
    id: string,
  ): Promise<RecordingView> {
    const recording = await this.findForViewer(this.prisma, userId, id);

    if (!recording || !this.canView(recording, userId)) {
      throw new NotFoundException('Запись не найдена');
    }

    if (recording.createdById !== userId) {
      throw new ForbiddenException(
        'Загружать файл может только создатель записи',
      );
    }

    if (recording.status !== RecordingStatus.UPLOADING) {
      throw new ConflictException('Файл этой записи уже обработан');
    }

    return recording;
  }

  private async assertCanCreate(
    db: RecordingDb,
    room: RoomJoinTarget,
    userId: number,
  ): Promise<void> {
    const unfinished = await db.conference.findFirst({
      where: {
        roomId: room.id,
        status: { in: [ConferenceStatus.ACTIVE, ConferenceStatus.EMPTY] },
      },
      select: { id: true },
    });
    const availability = getAvailabilityError(room, unfinished !== null);

    if (availability) {
      throw availability;
    }

    const allowList = await this.roomAccess.closedAllowList(room, db);

    if (!isAllowedByList(userId, allowList)) {
      throw new NotFoundException('Комната не найдена');
    }
  }

  private canView(recording: RecordingView, userId: number): boolean {
    if (recording.deletedAt || recording.room.deletedAt) {
      return false;
    }

    return (
      recording.createdById === userId ||
      recording.room.ownerId === userId ||
      recording.shares.length > 0
    );
  }

  private canManage(recording: RecordingView, userId: number): boolean {
    if (recording.deletedAt || recording.room.deletedAt) {
      return false;
    }

    return (
      recording.createdById === userId || recording.room.ownerId === userId
    );
  }

  private findForViewer(db: RecordingDb, userId: number, id: string) {
    return db.roomRecording.findUnique({
      where: { id },
      include: this.includeFor(userId, new Date()),
    });
  }

  private includeFor(viewerId: number, now: Date) {
    return {
      room: {
        select: {
          id: true,
          name: true,
          ownerId: true,
          deletedAt: true,
        },
      },
      createdBy: { select: recordingUserSelect },
      shares: {
        where: {
          userId: viewerId,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        select: { id: true },
        take: 1,
      },
    } satisfies Prisma.RoomRecordingInclude;
  }

  private async lockRecording(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "room_recordings" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }

  private visibleWhere(
    userId: number,
    query: RecordingListQueryDto,
    now: Date,
    from: Date | undefined,
    to: Date | undefined,
  ): Prisma.RoomRecordingWhereInput {
    const filters: Prisma.RoomRecordingWhereInput[] = [
      { deletedAt: null, room: { deletedAt: null } },
      this.scopeWhere(userId, query.scope, now),
    ];

    if (query.roomId) {
      filters.push({ roomId: query.roomId });
    }

    if (query.search) {
      filters.push({
        title: { contains: query.search, mode: 'insensitive' },
      });
    }

    if (from || to) {
      filters.push({
        createdAt: {
          ...(from ? { gte: from } : {}),
          ...(to ? { lt: to } : {}),
        },
      });
    }

    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      filters.push({
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      });
    }

    return { AND: filters };
  }

  private scopeWhere(
    userId: number,
    scope: RecordingScope | undefined,
    now: Date,
  ): Prisma.RoomRecordingWhereInput {
    const mine: Prisma.RoomRecordingWhereInput = { createdById: userId };
    const owned: Prisma.RoomRecordingWhereInput = {
      room: { ownerId: userId, deletedAt: null },
    };
    const shared: Prisma.RoomRecordingWhereInput = {
      shares: {
        some: {
          userId,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      },
    };

    if (scope === 'mine') {
      return mine;
    }

    if (scope === 'shared') {
      return shared;
    }

    return { OR: [mine, owned, shared] };
  }

  private assertDuration(duration: number): void {
    if (
      !Number.isInteger(duration) ||
      duration < 0 ||
      duration > RECORDING_DURATION_MAX_SECONDS
    ) {
      throw new BadRequestException(
        `duration должен быть целым числом секунд от 0 до ${RECORDING_DURATION_MAX_SECONDS}`,
      );
    }
  }

  private assertContentLength(length: number | undefined): void {
    if (length === undefined) {
      return;
    }

    if (length === 0) {
      throw new BadRequestException('Файл пуст');
    }

    if (length > this.maxBytes) {
      throw new PayloadTooLargeException(
        `Файл больше ${formatByteLimit(this.maxBytes)}`,
      );
    }
  }

  private assertDeclaredMime(
    contentType: string | undefined,
    expected: string,
  ): RecordingMimeType {
    const mimeType = parseRecordingMime(contentType);

    if (!mimeType || mimeType !== expected) {
      throw new BadRequestException(
        'Content-Type не совпадает с форматом записи. Допустимы video/webm и video/mp4',
      );
    }

    return mimeType;
  }

  private instant(value: string): Date {
    if (!isMeetingInstant(value)) {
      throw new BadRequestException(
        'Дата должна быть в ISO 8601 с часовым поясом',
      );
    }

    return new Date(value);
  }

  private mapUploadError(error: unknown): unknown {
    if (error instanceof RecordingFileRejectedError) {
      if (error.reason === 'too_large') {
        return new PayloadTooLargeException(error.message);
      }

      return new BadRequestException(error.message);
    }

    return error;
  }

  private normalizeShareError(error: unknown): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        return new ConflictException('Пользователь уже имеет доступ к записи');
      }

      if (error.code === 'P2003') {
        return new NotFoundException('Пользователь не найден');
      }
    }

    return error;
  }
}

function encodeCursor(recording: { id: string; createdAt: Date }): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: recording.createdAt.toISOString(),
      id: recording.id,
    }),
  ).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('createdAt' in parsed) ||
      !('id' in parsed)
    ) {
      throw new Error('cursor');
    }

    const createdAtValue = parsed.createdAt;
    const id = parsed.id;

    if (typeof createdAtValue !== 'string' || typeof id !== 'string') {
      throw new Error('cursor');
    }

    if (!UUID_PATTERN.test(id) || !isMeetingInstant(createdAtValue)) {
      throw new Error('cursor');
    }

    return { createdAt: new Date(createdAtValue), id };
  } catch (error) {
    if (error instanceof BadRequestException) {
      throw error;
    }

    throw new BadRequestException('Некорректный cursor');
  }
}

function notReadyMessage(status: RecordingStatus): string {
  if (status === RecordingStatus.UPLOADING) {
    return 'Запись ещё загружается';
  }

  if (
    status === RecordingStatus.STARTING ||
    status === RecordingStatus.RECORDING ||
    status === RecordingStatus.STOPPING ||
    status === RecordingStatus.PROCESSING
  ) {
    return 'Запись ещё не готова';
  }

  return 'Файл записи недоступен';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
