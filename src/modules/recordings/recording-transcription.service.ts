import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Prisma,
  RecordingAudioStatus,
  RecordingTranscriptionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { participantDisplayName } from '../conferences/dto/participant.dto.js';
import {
  RecordingTranscriptDto,
  RecordingTranscriptionStatusDto,
  TranscriptSegmentDto,
  TranscriptWordDto,
} from './dto/recording-transcript.dto.js';
import { RecordingsService } from './recordings.service.js';
import { StorageService } from './storage.service.js';
import type { TranscriptionProgress } from './transcription-job.js';
import {
  RecordingTranscriptionQueue,
  TranscriptionQueueUnavailableError,
} from './transcription-queue.js';
import {
  alignWords,
  shiftToVideo,
  timelineOffsetMs,
  videoDurationMs,
  type TimelineWord,
} from './transcript-timeline.js';
import {
  TranscriptionWorkerError,
  type TranscriptSegmentDraft,
  TranscriptionWorkerClient,
} from './transcription-worker.client.js';

const MANAGE_MESSAGE =
  'Запустить транскрипцию может создатель записи или владелец комнаты';

type ReadyTrack = {
  id: string;
  recordingId: string;
  participantId: string;
  storageKey: string;
};

type TranscriptionRow = {
  status: RecordingTranscriptionStatus;
  errorMessage: string | null;
  createdAt: Date;
  completedAt: Date | null;
};

/**
 * Ставит распознавание в очередь и сохраняет сегменты.
 * Сама модель здесь не вызывается: это делает Python worker по пути к файлу.
 */
@Injectable()
export class RecordingTranscriptionService {
  private readonly logger = new Logger(RecordingTranscriptionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly recordings: RecordingsService,
    private readonly storage: StorageService,
    private readonly queue: RecordingTranscriptionQueue,
    private readonly worker: TranscriptionWorkerClient,
  ) {}

  async request(
    userId: number,
    recordingId: string,
  ): Promise<RecordingTranscriptionStatusDto> {
    await this.recordings.assertCanManage(userId, recordingId, MANAGE_MESSAGE);
    const existing = await this.prisma.recordingTranscription.findUnique({
      where: { recordingId },
    });

    if (
      existing &&
      (existing.status === RecordingTranscriptionStatus.PENDING ||
        existing.status === RecordingTranscriptionStatus.PROCESSING)
    ) {
      await this.enqueue(
        recordingId,
        existing.status === RecordingTranscriptionStatus.PENDING,
        await this.trackIdsWithSegments(recordingId),
      );
      return toStatus(existing);
    }

    const tracks = await this.readyTracks(recordingId);

    if (tracks.length === 0) {
      const row = await this.prisma.recordingTranscription.upsert({
        where: { recordingId },
        create: {
          recordingId,
          status: RecordingTranscriptionStatus.COMPLETED,
          completedAt: new Date(),
          errorMessage: null,
        },
        update: {
          status: RecordingTranscriptionStatus.COMPLETED,
          completedAt: new Date(),
          errorMessage: null,
        },
      });
      await this.prisma.recordingTranscriptSegment.deleteMany({
        where: { recordingId },
      });
      await this.forgetJob(recordingId);
      this.logger.log(`У записи ${recordingId} нет готовых аудиодорожек`);
      return toStatus(row);
    }

    const row = await this.prisma.recordingTranscription.upsert({
      where: { recordingId },
      create: {
        recordingId,
        status: RecordingTranscriptionStatus.PENDING,
        completedAt: null,
        errorMessage: null,
      },
      update: {
        status: RecordingTranscriptionStatus.PENDING,
        completedAt: null,
        errorMessage: null,
      },
    });
    await this.enqueue(recordingId, true, []);
    this.logger.log(
      `Транскрипция записи ${recordingId} поставлена в очередь, дорожек: ${tracks.length}`,
    );
    return toStatus(row);
  }

  async status(
    userId: number,
    recordingId: string,
  ): Promise<RecordingTranscriptionStatusDto> {
    await this.recordings.assertCanView(userId, recordingId);
    return toStatus(await this.requireRow(recordingId));
  }

  async transcript(
    userId: number,
    recordingId: string,
  ): Promise<RecordingTranscriptDto> {
    await this.recordings.assertCanView(userId, recordingId);
    const row = await this.requireRow(recordingId);
    const recording = await this.prisma.roomRecording.findUnique({
      where: { id: recordingId },
      select: { startedAt: true, duration: true },
    });
    const stored = await this.prisma.recordingTranscriptSegment.findMany({
      where: { recordingId },
      include: {
        audioTrack: { select: { startedAt: true } },
        participant: {
          include: { user: { select: { name: true, avatarUrl: true } } },
        },
      },
    });
    const aligned = stored.map((segment) =>
      this.placedSegment(recording?.startedAt ?? null, segment),
    );
    const changed = aligned.filter((item) => item.changed);

    if (changed.length > 0) {
      await this.prisma.$transaction(
        changed.map((item) =>
          this.prisma.recordingTranscriptSegment.update({
            where: { id: item.segment.id },
            data: {
              videoStartTime: item.video?.videoStartTime ?? null,
              videoEndTime: item.video?.videoEndTime ?? null,
              words:
                item.words === null
                  ? Prisma.DbNull
                  : (item.words as unknown as Prisma.InputJsonValue),
            },
          }),
        ),
      );
    }

    const segments = aligned
      .filter((item) => item.video)
      .map((item) => ({
        id: item.segment.id,
        participantId: item.segment.participantId,
        participantName: participantDisplayName(item.segment.participant),
        startTime: item.video!.videoStartTime,
        endTime: item.video!.videoEndTime,
        text: item.segment.text,
        words: videoWords(item.words),
      }))
      .sort((left, right) => {
        const byTime = left.startTime - right.startTime;

        return byTime === 0 ? left.id.localeCompare(right.id) : byTime;
      });

    return {
      status: row.status,
      duration: videoDurationMs(recording?.duration ?? null),
      segments,
    };
  }

  async listForUser(
    userId: number,
    query: {
      page: number;
      limit: number;
      recordingId?: string;
      status?: RecordingTranscriptionStatus;
    },
  ) {
    const limit = clampLimit(query.limit);
    const page = Math.max(query.page, 1);
    const where: Prisma.RecordingTranscriptionWhereInput = {
      recording: this.visibleRecordingWhere(userId, query.recordingId),
      ...(query.status ? { status: query.status } : {}),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.recordingTranscription.count({ where }),
      this.prisma.recordingTranscription.findMany({
        where,
        include: {
          recording: {
            select: {
              id: true,
              title: true,
              roomId: true,
              room: { select: { name: true } },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items: rows.map((row) => ({
        recordingId: row.recordingId,
        recordingTitle: row.recording.title,
        roomId: row.recording.roomId,
        roomName: row.recording.room.name,
        status: row.status,
        errorMessage: row.errorMessage,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
      })),
      total,
      page,
      limit,
    };
  }

  async listSegments(
    userId: number,
    recordingId: string,
    page: number,
    limit: number,
  ) {
    await this.recordings.assertCanView(userId, recordingId);
    await this.requireRow(recordingId);
    const take = clampLimit(limit);
    const currentPage = Math.max(page, 1);
    const where = { recordingId };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.recordingTranscriptSegment.count({ where }),
      this.prisma.recordingTranscriptSegment.findMany({
        where,
        include: {
          participant: {
            include: { user: { select: { name: true, avatarUrl: true } } },
          },
        },
        orderBy: [{ startTime: 'asc' }, { id: 'asc' }],
        skip: (currentPage - 1) * take,
        take,
      }),
    ]);

    return {
      recordingId,
      items: rows.map((segment) => toEditableSegment(segment)),
      total,
      page: currentPage,
      limit: take,
    };
  }

  /**
   * Исправляет текст реплики. Участник, дорожка и метки времени не меняются.
   * Распознавание повторно не запускается.
   */
  async updateSegment(
    userId: number,
    recordingId: string,
    segmentId: string,
    text: string,
  ) {
    await this.recordings.assertCanManage(
      userId,
      recordingId,
      'Исправлять расшифровку может создатель записи или владелец комнаты',
    );
    const segment = await this.prisma.recordingTranscriptSegment.findFirst({
      where: { id: segmentId, recordingId },
      include: {
        participant: {
          include: { user: { select: { name: true, avatarUrl: true } } },
        },
      },
    });

    if (!segment) {
      throw new NotFoundException('Реплика не найдена');
    }

    const updated = await this.prisma.recordingTranscriptSegment.update({
      where: { id: segmentId },
      data: { text },
      include: {
        participant: {
          include: { user: { select: { name: true, avatarUrl: true } } },
        },
      },
    });

    return toEditableSegment(updated);
  }

  /** Удаляет одну ошибочную реплику и не ставит запись в очередь заново. */
  async deleteSegment(
    userId: number,
    recordingId: string,
    segmentId: string,
  ): Promise<void> {
    await this.recordings.assertCanManage(
      userId,
      recordingId,
      'Удалять реплику может создатель записи или владелец комнаты',
    );
    const removed = await this.prisma.recordingTranscriptSegment.deleteMany({
      where: { id: segmentId, recordingId },
    });

    if (removed.count === 0) {
      throw new NotFoundException('Реплика не найдена');
    }
  }

  /** Удаляет расшифровку и её реплики. Файл записи остаётся. */
  async deleteTranscription(
    userId: number,
    recordingId: string,
  ): Promise<void> {
    await this.recordings.assertCanManage(
      userId,
      recordingId,
      'Удалять расшифровку может создатель записи или владелец комнаты',
    );
    const row = await this.requireRow(recordingId);

    if (
      row.status === RecordingTranscriptionStatus.PENDING ||
      row.status === RecordingTranscriptionStatus.PROCESSING
    ) {
      throw new ConflictException(
        'Нельзя удалить расшифровку, пока распознавание не завершилось',
      );
    }

    await this.prisma.$transaction([
      this.prisma.recordingTranscriptSegment.deleteMany({
        where: { recordingId },
      }),
      this.prisma.recordingTranscription.delete({ where: { recordingId } }),
    ]);
    await this.forgetJob(recordingId);
  }

  async search(
    userId: number,
    query: { text: string; page: number; limit: number; recordingId?: string },
  ) {
    const text = query.text.trim();

    if (text.length < 2) {
      throw new BadRequestException(
        'Запрос должен содержать хотя бы 2 символа',
      );
    }

    const limit = clampLimit(query.limit);
    const page = Math.max(query.page, 1);
    const where: Prisma.RecordingTranscriptSegmentWhereInput = {
      text: { contains: text, mode: 'insensitive' },
      recording: this.visibleRecordingWhere(userId, query.recordingId),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.recordingTranscriptSegment.count({ where }),
      this.prisma.recordingTranscriptSegment.findMany({
        where,
        include: {
          recording: { select: { id: true, title: true } },
          participant: {
            include: { user: { select: { name: true, avatarUrl: true } } },
          },
        },
        orderBy: [{ recordingId: 'asc' }, { startTime: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      items: rows.map((segment) => ({
        ...toEditableSegment(segment),
        recordingId: segment.recordingId,
        recordingTitle: segment.recording.title,
        text: snippet(segment.text, text),
      })),
      total,
      page,
      limit,
    };
  }

  private visibleRecordingWhere(
    userId: number,
    recordingId?: string,
  ): Prisma.RoomRecordingWhereInput {
    const now = new Date();

    return {
      deletedAt: null,
      ...(recordingId ? { id: recordingId } : {}),
      room: { deletedAt: null },
      OR: [
        { createdById: userId },
        { room: { ownerId: userId, deletedAt: null } },
        {
          shares: {
            some: {
              userId,
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
          },
        },
      ],
    };
  }

  /** Подбирает задачи, которые остались в PostgreSQL после потери Redis или рестарта. */
  async recover(): Promise<void> {
    if (!this.queue.connected) {
      return;
    }

    const rows = await this.prisma.recordingTranscription.findMany({
      where: {
        status: {
          in: [
            RecordingTranscriptionStatus.PENDING,
            RecordingTranscriptionStatus.PROCESSING,
          ],
        },
        recording: { deletedAt: null },
      },
      select: { recordingId: true, status: true },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });

    for (const row of rows) {
      const replace = row.status === RecordingTranscriptionStatus.PENDING;
      await this.enqueue(
        row.recordingId,
        replace,
        replace ? [] : await this.trackIdsWithSegments(row.recordingId),
      );
    }
  }

  async run(progress: TranscriptionProgress): Promise<void> {
    const recordingId = progress.data.recordingId;
    const current = await this.prisma.recordingTranscription.findUnique({
      where: { recordingId },
    });

    if (
      !current ||
      current.status === RecordingTranscriptionStatus.COMPLETED ||
      current.status === RecordingTranscriptionStatus.FAILED
    ) {
      return;
    }

    const recording = await this.prisma.roomRecording.findUnique({
      where: { id: recordingId },
      select: { deletedAt: true },
    });

    if (!recording || recording.deletedAt) {
      await this.markFailed(recordingId, 'Запись удалена');
      return;
    }

    if (progress.data.replace && !progress.data.prepared) {
      await this.prisma.recordingTranscriptSegment.deleteMany({
        where: { recordingId },
      });
      progress.data.prepared = true;
      progress.data.doneTrackIds = [];
      progress.data.failedTrackIds = [];
      await progress.updateData({ ...progress.data });
    }

    const started = await this.prisma.recordingTranscription.updateMany({
      where: {
        recordingId,
        status: {
          in: [
            RecordingTranscriptionStatus.PENDING,
            RecordingTranscriptionStatus.PROCESSING,
          ],
        },
      },
      data: {
        status: RecordingTranscriptionStatus.PROCESSING,
        errorMessage: null,
        completedAt: null,
      },
    });

    if (started.count === 0) {
      return;
    }

    const tracks = await this.readyTracks(recordingId);
    const done = new Set(progress.data.doneTrackIds);
    const failed = new Set(progress.data.failedTrackIds ?? []);

    if (progress.data.prepared) {
      for (const id of await this.trackIdsWithSegments(recordingId)) {
        done.add(id);
      }
    }

    const startedAt = Date.now();
    const trackErrors: string[] = [];
    let transcribed = 0;
    this.logger.log(
      `Старт транскрипции ${recordingId}, дорожек: ${tracks.length}`,
    );

    for (const track of tracks) {
      if (done.has(track.id)) {
        if (!failed.has(track.id)) {
          transcribed += 1;
        }
        continue;
      }

      const failure = await this.transcribeTrack(recordingId, track);

      if (failure) {
        trackErrors.push(failure);
        failed.add(track.id);
      } else {
        transcribed += 1;
      }

      done.add(track.id);
      progress.data.doneTrackIds = [...done];
      progress.data.failedTrackIds = [...failed];
      progress.data.prepared = true;
      await progress.updateData({
        ...progress.data,
        doneTrackIds: [...done],
        failedTrackIds: [...failed],
      });
    }

    if (transcribed === 0 && trackErrors.length > 0) {
      await this.markFailed(recordingId, trackErrors[0]);
      this.logger.error(
        `Транскрипция ${recordingId} не выполнена: ${trackErrors[0]}`,
      );
      return;
    }

    const segments = await this.prisma.recordingTranscriptSegment.count({
      where: { recordingId },
    });
    await this.prisma.recordingTranscription.updateMany({
      where: {
        recordingId,
        status: RecordingTranscriptionStatus.PROCESSING,
      },
      data: {
        status: RecordingTranscriptionStatus.COMPLETED,
        errorMessage: null,
        completedAt: new Date(),
      },
    });
    this.logger.log(
      `Транскрипция ${recordingId} готова за ${Date.now() - startedAt} мс, сегментов: ${segments}`,
    );
  }

  async markFailed(recordingId: string, message: string): Promise<void> {
    await this.prisma.recordingTranscription.updateMany({
      where: {
        recordingId,
        status: {
          in: [
            RecordingTranscriptionStatus.PENDING,
            RecordingTranscriptionStatus.PROCESSING,
          ],
        },
      },
      data: {
        status: RecordingTranscriptionStatus.FAILED,
        errorMessage: clip(message),
        completedAt: new Date(),
      },
    });
  }

  /** null — дорожка распознана, в том числе если в ней нет речи. */
  private async transcribeTrack(
    recordingId: string,
    track: ReadyTrack,
  ): Promise<string | null> {
    const key = this.storage.acceptedAudioKey(track.storageKey);

    if (!key) {
      this.logger.error(
        `Отклонён ключ дорожки ${track.id} записи ${recordingId}`,
      );
      await this.replaceSegments(track, []);
      return 'Недопустимый ключ аудиофайла';
    }

    const file = await this.storage.inspectAudioOgg(key);

    if (file.kind === 'missing') {
      this.logger.warn(`Файл дорожки ${track.id} ещё не доступен`);
      throw new TranscriptionWorkerError('Аудиофайл ещё не доступен', true);
    }

    if (file.kind === 'invalid') {
      this.logger.warn(`Дорожка ${track.id} пропущена: ${file.reason}`);
      await this.replaceSegments(track, []);
      return file.reason;
    }

    const startedAt = Date.now();

    try {
      const result = await this.worker.transcribe(key);
      await this.replaceSegments(track, result.segments);
      this.logger.log(
        `Дорожка ${track.id} записи ${recordingId}: ${result.segments.length} сегментов за ${Date.now() - startedAt} мс, worker ${result.processingMs} мс`,
      );
      return null;
    } catch (error) {
      if (error instanceof TranscriptionWorkerError && error.retryable) {
        this.logger.warn(
          `Временная ошибка дорожки ${track.id} записи ${recordingId}: ${error.message}`,
        );
        throw error;
      }

      const message =
        error instanceof Error
          ? error.message
          : 'Не удалось распознать аудиодорожку';
      this.logger.error(
        `Дорожка ${track.id} записи ${recordingId}: ${message}`,
      );
      await this.replaceSegments(track, []);
      return message;
    }
  }

  private async replaceSegments(
    track: ReadyTrack,
    segments: TranscriptSegmentDraft[],
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "recording_audio_tracks" WHERE "id" = ${track.id}::uuid FOR UPDATE`;
      const recording = await tx.roomRecording.findUnique({
        where: { id: track.recordingId },
        select: { startedAt: true },
      });
      const audio = await tx.recordingAudioTrack.findUnique({
        where: { id: track.id },
        select: { startedAt: true },
      });
      const offset = timelineOffsetMs(
        recording?.startedAt ?? null,
        audio?.startedAt ?? null,
      );

      await tx.recordingTranscriptSegment.deleteMany({
        where: { audioTrackId: track.id },
      });

      if (segments.length === 0) {
        return;
      }

      await tx.recordingTranscriptSegment.createMany({
        data: segments.map((segment) => {
          const video =
            offset === null
              ? null
              : shiftToVideo(offset, segment.startTime, segment.endTime);
          const words = alignWords(segment.words, video ? offset : null);

          return {
            recordingId: track.recordingId,
            audioTrackId: track.id,
            participantId: track.participantId,
            startTime: segment.startTime,
            endTime: segment.endTime,
            videoStartTime: video?.videoStartTime ?? null,
            videoEndTime: video?.videoEndTime ?? null,
            text: segment.text,
            ...(words === null
              ? {}
              : { words: words as unknown as Prisma.InputJsonValue }),
          };
        }),
      });
    });
  }

  private readyTracks(recordingId: string): Promise<ReadyTrack[]> {
    return this.prisma.recordingAudioTrack.findMany({
      where: {
        recordingId,
        status: RecordingAudioStatus.READY,
      },
      orderBy: [{ startedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        recordingId: true,
        participantId: true,
        storageKey: true,
      },
    });
  }

  private async enqueue(
    recordingId: string,
    replace: boolean,
    doneTrackIds: string[],
  ): Promise<void> {
    try {
      await this.queue.ensure(recordingId, replace, doneTrackIds);
    } catch (error) {
      if (error instanceof TranscriptionQueueUnavailableError) {
        throw new ServiceUnavailableException(error.message);
      }

      throw error;
    }
  }

  private async forgetJob(recordingId: string): Promise<void> {
    try {
      await this.queue.remove(recordingId);
    } catch (error) {
      if (error instanceof TranscriptionQueueUnavailableError) {
        this.logger.warn(
          `Не удалось снять задачу записи ${recordingId}: очередь недоступна`,
        );
        return;
      }

      throw error;
    }
  }

  private async trackIdsWithSegments(recordingId: string): Promise<string[]> {
    const rows = await this.prisma.recordingTranscriptSegment.findMany({
      where: { recordingId },
      distinct: ['audioTrackId'],
      select: { audioTrackId: true },
    });

    return rows.map((row) => row.audioTrackId);
  }

  private placedSegment<
    T extends {
      id: string;
      startTime: number;
      endTime: number;
      videoStartTime: number | null;
      videoEndTime: number | null;
      words: Prisma.JsonValue;
      audioTrack: { startedAt: Date | null };
    },
  >(videoStartedAt: Date | null, segment: T) {
    const offset = timelineOffsetMs(
      videoStartedAt,
      segment.audioTrack.startedAt,
    );
    const video =
      offset === null
        ? null
        : shiftToVideo(offset, segment.startTime, segment.endTime);
    const words = alignWords(storedAudioWords(segment.words), offset);
    const changed =
      segment.videoStartTime !== (video?.videoStartTime ?? null) ||
      segment.videoEndTime !== (video?.videoEndTime ?? null) ||
      wordTimeline(segment.words) !== nextWordTimeline(words);

    return { segment, video, words, changed };
  }

  private async requireRow(recordingId: string): Promise<TranscriptionRow> {
    const row = await this.prisma.recordingTranscription.findUnique({
      where: { recordingId },
    });

    if (!row) {
      throw new NotFoundException('Транскрипция не запускалась');
    }

    return row;
  }
}

function toStatus(row: TranscriptionRow): RecordingTranscriptionStatusDto {
  return {
    status: row.status,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

function nextWordTimeline(words: TimelineWord[] | null): string {
  return JSON.stringify({
    words:
      words?.map((word) => ({
        text: word.text,
        startTime: word.startTime,
        endTime: word.endTime,
      })) ?? [],
    video:
      words?.map((word) => [
        word.videoStartTime ?? null,
        word.videoEndTime ?? null,
      ]) ?? [],
  });
}

function wordTimeline(value: Prisma.JsonValue): string {
  const words = storedAudioWords(value) ?? [];
  const video = Array.isArray(value)
    ? value.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return [null, null];
        }

        const record = item as Record<string, unknown>;

        return [
          typeof record.videoStartTime === 'number'
            ? record.videoStartTime
            : null,
          typeof record.videoEndTime === 'number' ? record.videoEndTime : null,
        ];
      })
    : [];

  return JSON.stringify({ words, video });
}

function videoWords(words: TimelineWord[] | null): TranscriptWordDto[] | null {
  if (!words) {
    return null;
  }

  const visible: TranscriptWordDto[] = [];

  for (const word of words) {
    if (word.videoStartTime === undefined || word.videoEndTime === undefined) {
      continue;
    }

    visible.push({
      text: word.text,
      startTime: word.videoStartTime,
      endTime: word.videoEndTime,
    });
  }

  return visible.length > 0 ? visible : null;
}

function storedAudioWords(
  value: Prisma.JsonValue,
): Array<{ text: string; startTime: number; endTime: number }> | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const words: Array<{ text: string; startTime: number; endTime: number }> = [];

  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }

    const record = item as Record<string, unknown>;

    if (
      typeof record.text !== 'string' ||
      typeof record.startTime !== 'number' ||
      typeof record.endTime !== 'number'
    ) {
      continue;
    }

    words.push({
      text: record.text,
      startTime: record.startTime,
      endTime: record.endTime,
    });
  }

  return words;
}

function clip(message: string): string {
  const cleaned = message.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();

  if (/bearer|api[_-]?secret|transcription_worker_token/i.test(cleaned)) {
    return 'Ошибка транскрипции';
  }

  return cleaned.slice(0, 500) || 'Ошибка транскрипции';
}

const SEGMENT_PAGE_MAX = 50;

function clampLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    return 20;
  }

  return Math.min(limit, SEGMENT_PAGE_MAX);
}

function toEditableSegment(segment: {
  id: string;
  recordingId: string;
  participantId: string;
  startTime: number;
  endTime: number;
  videoStartTime: number | null;
  videoEndTime: number | null;
  text: string;
  participant: Parameters<typeof participantDisplayName>[0];
}) {
  return {
    id: segment.id,
    recordingId: segment.recordingId,
    participantId: segment.participantId,
    participantName: participantDisplayName(segment.participant),
    startTime: segment.startTime,
    endTime: segment.endTime,
    videoStartTime: segment.videoStartTime,
    videoEndTime: segment.videoEndTime,
    text: segment.text,
  };
}

function snippet(text: string, query: string): string {
  const max = 240;

  if (text.length <= max) {
    return text;
  }

  const index = text.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, (index < 0 ? 0 : index) - 80);
  const slice = text.slice(start, start + max);
  const prefix = start > 0 ? '…' : '';
  const suffix = start + max < text.length ? '…' : '';

  return `${prefix}${slice}${suffix}`;
}
