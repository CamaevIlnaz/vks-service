import {
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ConferenceStatus,
  Prisma,
  RecordingSource,
  RecordingStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { ConferenceEventsService } from '../conferences/conference-events.service.js';
import {
  LiveKitEgressError,
  LiveKitEgressService,
  type LiveKitEgressPhase,
  type LiveKitEgressState,
} from '../media/livekit-egress.service.js';
import { UNFINISHED_CONFERENCE_STATUSES } from '../conferences/conference-lifecycle.js';
import {
  getAvailabilityError,
  isAllowedByList,
  type RoomJoinTarget,
} from '../rooms/room-access.js';
import { RoomAccessService } from '../rooms/room-access.service.js';
import { CreateRecordingDto } from './dto/create-recording.dto.js';
import { RecordingDto, type RecordingView } from './dto/recording.dto.js';
import {
  RECORDING_SOCKET_EVENTS,
  type RecordingSignal,
  type RecordingSocketEvent,
} from './recording-signal.js';
import { UUID_PATTERN } from './recording.constants.js';
import { RecordingAudioService } from './recording-audio.service.js';
import { StorageService } from './storage.service.js';

const LIVE_STATUSES: RecordingStatus[] = [
  RecordingStatus.STARTING,
  RecordingStatus.RECORDING,
  RecordingStatus.STOPPING,
  RecordingStatus.PROCESSING,
];

const STOP_FORBIDDEN =
  'Остановить запись может её создатель или владелец комнаты';

/** Сколько ждать файл или пропавший Egress, прежде чем закрыть запись как неуспешную. */
const EGRESS_LOST_AFTER_MS = 2 * 60_000;

const recordingUserSelect = {
  id: true,
  name: true,
  email: true,
  avatarUrl: true,
} satisfies Prisma.UserSelect;

type SignalTarget = (
  event: RecordingSocketEvent,
  payload: RecordingSignal,
) => void;

/**
 * Серверная запись активной конференции через LiveKit Egress.
 * Клиентская загрузка файла остаётся в RecordingsService.
 */
// Explicit forwardRef supplies the injection token; defer emitted ESM type metadata.
type DeferredService<T> = T;

@Injectable()
export class EgressRecordingsService implements OnModuleInit {
  private readonly logger = new Logger(EgressRecordingsService.name);
  private readonly launching = new Set<string>();
  private readonly pending = new Map<string, LiveKitEgressState>();
  private reconciling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly roomAccess: RoomAccessService,
    private readonly storage: StorageService,
    private readonly livekit: LiveKitEgressService,
    private readonly audio: RecordingAudioService,
    @Inject(forwardRef(() => ConferenceEventsService))
    private readonly events: DeferredService<ConferenceEventsService>,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.VITEST) {
      return;
    }

    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(
        `Не удалось сверить записи при запуске: ${errorText(error)}`,
      );
    }
  }

  async start(userId: number, dto: CreateRecordingDto): Promise<RecordingDto> {
    const created = await this.reserve(userId, dto);
    this.launching.add(created.id);
    let started: LiveKitEgressState | null = null;

    try {
      const exists = await this.livekit.roomExists(created.livekitRoomName);

      if (!exists) {
        await this.fail(created.id, 'Медиакомната конференции не найдена');
        throw new ConflictException('Медиакомната конференции не найдена');
      }

      started = await this.livekit.startRoomComposite(
        created.livekitRoomName,
        created.id,
      );
      const decision = await this.rememberEgress(created.id, started);

      if (decision === 'stop') {
        await this.stopQuiet(started.egressId);
      }

      await this.drain(started.egressId);
      const recording = await this.load(userId, created.id);

      if (
        recording.status === RecordingStatus.STARTING ||
        recording.status === RecordingStatus.RECORDING
      ) {
        this.publish(recording, RECORDING_SOCKET_EVENTS.started);

        try {
          await this.audio.syncTracks(recording.id);
        } catch (error) {
          this.logger.error(
            `Не удалось запустить аудиотреки записи ${recording.id}: ${errorText(error)}`,
          );
        }
      }

      return RecordingDto.fromEntity(recording, userId);
    } catch (error) {
      if (started) {
        await this.stopQuiet(started.egressId);
      }

      if (
        error instanceof ConflictException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }

      await this.fail(created.id, 'Не удалось запустить запись');
      this.logger.error(
        `Не удалось запустить запись ${created.id}: ${errorText(error)}`,
      );
      throw new ServiceUnavailableException('Не удалось запустить запись');
    } finally {
      this.launching.delete(created.id);
    }
  }

  async stop(userId: number, id: string): Promise<RecordingDto> {
    await this.assertCanStop(userId, id);
    await this.halt(id);

    return RecordingDto.fromEntity(await this.load(userId, id), userId);
  }

  /** Останавливает серверные записи медиакомнаты. Ошибка Egress не отменяет завершение конференции. */
  async stopForConference(conferenceId: string): Promise<void> {
    const rows = await this.prisma.roomRecording.findMany({
      where: {
        livekitRoomName: conferenceId,
        source: RecordingSource.LIVEKIT_EGRESS,
        deletedAt: null,
        status: {
          in: [
            RecordingStatus.STARTING,
            RecordingStatus.RECORDING,
            RecordingStatus.STOPPING,
          ],
        },
      },
      select: { id: true },
    });

    for (const row of rows) {
      try {
        await this.halt(row.id);
      } catch (error) {
        this.logger.error(
          `Не удалось остановить запись ${row.id}: ${errorText(error)}`,
        );
      }
    }
  }

  async onDeleted(id: string): Promise<void> {
    const recording = await this.prisma.roomRecording.findUnique({
      where: { id },
      select: { egressId: true, source: true },
    });

    if (recording?.source !== RecordingSource.LIVEKIT_EGRESS) {
      return;
    }

    await this.audio.stopAll(id);

    if (recording.egressId) {
      await this.stopQuiet(recording.egressId);
    }
  }

  async publishCurrent(
    conferenceId: string,
    emit: SignalTarget,
  ): Promise<void> {
    const recording = await this.prisma.roomRecording.findFirst({
      where: {
        livekitRoomName: conferenceId,
        source: RecordingSource.LIVEKIT_EGRESS,
        deletedAt: null,
        status: { in: LIVE_STATUSES },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!recording?.livekitRoomName) {
      return;
    }

    const event =
      recording.status === RecordingStatus.STOPPING ||
      recording.status === RecordingStatus.PROCESSING
        ? RECORDING_SOCKET_EVENTS.stopped
        : RECORDING_SOCKET_EVENTS.started;

    emit(event, signalOf(recording));
  }

  async handleState(state: LiveKitEgressState): Promise<void> {
    if (state.audioFile) {
      await this.audio.handleEgress(state);
      return;
    }

    const id = await this.lookupId(state);

    if (!id) {
      this.queue(state);
      return;
    }

    const action = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const current = await tx.roomRecording.findUnique({ where: { id } });

      if (
        !current ||
        current.deletedAt ||
        current.source !== RecordingSource.LIVEKIT_EGRESS
      ) {
        return null;
      }

      if (current.status === RecordingStatus.READY) {
        await this.attachEgressId(tx, current, state);
        return null;
      }

      if (isFailure(state.status)) {
        if (current.status === RecordingStatus.FAILED) {
          return null;
        }

        const updated = await tx.roomRecording.update({
          where: { id },
          data: failureData(state),
        });

        return {
          event: RECORDING_SOCKET_EVENTS.failed,
          recording: updated,
        };
      }

      if (state.status === 'complete') {
        return { complete: true as const };
      }

      const next = forwardStatus(current.status, state.status);
      const data: Prisma.RoomRecordingUpdateInput = {};

      if (!current.egressId && state.egressId) {
        data.egressId = state.egressId;
      }

      if (!current.startedAt && state.startedAt) {
        data.startedAt = state.startedAt;
      }

      if (next && next !== current.status) {
        data.status = next;
      }

      if (Object.keys(data).length === 0) {
        return null;
      }

      const updated = await tx.roomRecording.update({ where: { id }, data });

      return {
        event: eventFor(current.status, updated.status),
        recording: updated,
      };
    });

    if (!action) {
      return;
    }

    if ('complete' in action) {
      await this.finishFromFile(id, state);
      return;
    }

    if (action.event) {
      this.publish(action.recording, action.event);
    }
  }

  /** Сверяет незавершённые серверные записи с Egress. Потерянный webhook не оставляет запись навсегда. */
  async reconcile(now = new Date()): Promise<void> {
    if (this.reconciling) {
      return;
    }

    this.reconciling = true;

    try {
      let states: LiveKitEgressState[];

      try {
        states = await this.livekit.list();
      } catch (error) {
        this.logger.error(
          `LiveKit Egress недоступен, сверка пропущена: ${errorText(error)}`,
        );
        return;
      }

      const open = await this.prisma.roomRecording.findMany({
        where: {
          source: RecordingSource.LIVEKIT_EGRESS,
          deletedAt: null,
          status: { in: LIVE_STATUSES },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });
      const videoStates = states.filter((state) => !state.audioFile);
      const byEgress = new Map(
        videoStates
          .filter((state) => state.egressId)
          .map((state) => [state.egressId, state]),
      );

      for (const recording of open) {
        if (this.launching.has(recording.id)) {
          continue;
        }

        const state =
          (recording.egressId ? byEgress.get(recording.egressId) : undefined) ??
          videoStates.find((item) => item.recordingId === recording.id) ??
          null;

        if (state) {
          await this.handleState(state);
          continue;
        }

        const file = await this.storage.inspectEgressMp4(recording.id);

        if (file.kind === 'ready') {
          await this.finishFromFile(recording.id, {
            egressId: recording.egressId ?? '',
            roomName: recording.livekitRoomName ?? '',
            recordingId: recording.id,
            status: 'complete',
            error: null,
            startedAt: recording.startedAt,
            endedAt: now,
            durationSeconds: recording.duration,
          });
          continue;
        }

        if (
          now.getTime() - recording.updatedAt.getTime() <
          EGRESS_LOST_AFTER_MS
        ) {
          continue;
        }

        await this.fail(recording.id, 'Запись не найдена в LiveKit Egress');
      }

      await this.audio.reconcile(states, now);
    } finally {
      this.reconciling = false;
    }
  }

  private async reserve(
    userId: number,
    dto: CreateRecordingDto,
  ): Promise<{ id: string; livekitRoomName: string }> {
    try {
      return await this.prisma.$transaction(async (tx) => {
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
        const conference = await tx.conference.findFirst({
          where: {
            roomId: room.id,
            status: { in: UNFINISHED_CONFERENCE_STATUSES },
          },
          orderBy: { startedAt: 'desc' },
          select: { id: true },
        });

        if (!conference) {
          throw new ConflictException('В комнате нет активной конференции');
        }

        const active = await tx.roomRecording.findFirst({
          where: {
            roomId: room.id,
            deletedAt: null,
            source: RecordingSource.LIVEKIT_EGRESS,
            status: { in: LIVE_STATUSES },
          },
          select: { id: true },
        });

        if (active) {
          throw new ConflictException('В комнате уже идёт запись');
        }

        const recording = await tx.roomRecording.create({
          data: {
            roomId: room.id,
            createdById: userId,
            title: dto.title,
            mimeType: 'video/mp4',
            status: RecordingStatus.STARTING,
            source: RecordingSource.LIVEKIT_EGRESS,
            livekitRoomName: conference.id,
          },
          select: { id: true, livekitRoomName: true },
        });

        return {
          id: recording.id,
          livekitRoomName: recording.livekitRoomName ?? conference.id,
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('В комнате уже идёт запись');
      }

      throw error;
    }
  }

  private async assertCanCreate(
    db: Prisma.TransactionClient,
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

  private async assertCanStop(userId: number, id: string): Promise<void> {
    const recording = await this.loadView(userId, id);

    if (!recording || !canView(recording, userId)) {
      throw new NotFoundException('Запись не найдена');
    }

    if (!canManage(recording, userId)) {
      throw new ForbiddenException(STOP_FORBIDDEN);
    }

    if (recording.source !== RecordingSource.LIVEKIT_EGRESS) {
      throw new ConflictException('Остановить можно только серверную запись');
    }
  }

  private async halt(id: string): Promise<void> {
    const snapshot = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const current = await tx.roomRecording.findUnique({ where: { id } });

      if (
        !current ||
        current.deletedAt ||
        current.source !== RecordingSource.LIVEKIT_EGRESS
      ) {
        return null;
      }

      if (
        current.status === RecordingStatus.READY ||
        current.status === RecordingStatus.FAILED
      ) {
        return { egressId: current.egressId, call: false, stopped: false };
      }

      const stopped = current.status !== RecordingStatus.STOPPING;

      if (
        current.status === RecordingStatus.STARTING ||
        current.status === RecordingStatus.RECORDING
      ) {
        const updated = await tx.roomRecording.update({
          where: { id },
          data: { status: RecordingStatus.STOPPING },
        });

        return {
          egressId: updated.egressId,
          call: true,
          stopped,
          recording: updated,
        };
      }

      return {
        egressId: current.egressId,
        call: Boolean(current.egressId),
        stopped: false,
      };
    });

    if (!snapshot) {
      return;
    }

    try {
      await this.audio.stopAll(id);
    } catch (error) {
      this.logger.error(
        `Не удалось остановить аудиотреки записи ${id}: ${errorText(error)}`,
      );
    }

    if (snapshot.stopped && snapshot.recording) {
      this.publish(snapshot.recording, RECORDING_SOCKET_EVENTS.stopped);
    }

    if (!snapshot.call || !snapshot.egressId) {
      return;
    }

    try {
      await this.handleState(await this.livekit.stop(snapshot.egressId));
    } catch (error) {
      if (error instanceof LiveKitEgressError && error.finished) {
        await this.reconcile();
        return;
      }

      this.logger.error(
        `Не удалось остановить Egress записи ${id}: ${errorText(error)}`,
      );
    }
  }

  private async rememberEgress(
    id: string,
    state: LiveKitEgressState,
  ): Promise<'ok' | 'stop'> {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const current = await tx.roomRecording.findUnique({ where: { id } });

      if (!current || current.deletedAt) {
        return 'stop';
      }

      if (current.egressId && current.egressId !== state.egressId) {
        return 'stop';
      }

      const data: Prisma.RoomRecordingUpdateInput = {};

      if (!current.egressId) {
        data.egressId = state.egressId;
      }

      if (!current.startedAt && state.startedAt) {
        data.startedAt = state.startedAt;
      }

      if (
        current.status === RecordingStatus.STARTING &&
        state.status === 'active'
      ) {
        data.status = RecordingStatus.RECORDING;
      }

      if (Object.keys(data).length > 0) {
        await tx.roomRecording.update({ where: { id }, data });
      }

      return current.status === RecordingStatus.STOPPING ||
        current.status === RecordingStatus.FAILED
        ? 'stop'
        : 'ok';
    });
  }

  private async finishFromFile(
    id: string,
    state: LiveKitEgressState,
  ): Promise<void> {
    const file = await this.storage.inspectEgressMp4(id);
    const outcome = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const current = await tx.roomRecording.findUnique({ where: { id } });

      if (
        !current ||
        current.deletedAt ||
        current.source !== RecordingSource.LIVEKIT_EGRESS ||
        current.status === RecordingStatus.READY
      ) {
        return null;
      }

      if (file.kind === 'ready') {
        const updated = await tx.roomRecording.updateMany({
          where: { id, deletedAt: null, status: { in: LIVE_STATUSES } },
          data: {
            status: RecordingStatus.READY,
            storageKey: file.storageKey,
            mimeType: 'video/mp4',
            fileSize: file.fileSize,
            duration: state.durationSeconds ?? current.duration,
            egressId: current.egressId ?? (state.egressId || null),
            startedAt:
              state.fileStartedAt ?? current.startedAt ?? state.startedAt,
            endedAt: state.endedAt ?? new Date(),
            completedAt: new Date(),
            errorMessage: null,
          },
        });

        if (updated.count === 0) {
          return null;
        }

        return {
          event: RECORDING_SOCKET_EVENTS.ready,
          recording: await tx.roomRecording.findUniqueOrThrow({
            where: { id },
          }),
        };
      }

      if (file.kind === 'missing') {
        if (
          current.status === RecordingStatus.PROCESSING &&
          Date.now() - current.updatedAt.getTime() >= EGRESS_LOST_AFTER_MS
        ) {
          await tx.roomRecording.update({
            where: { id },
            data: failureData(
              state,
              'Файл записи не появился после завершения Egress',
            ),
          });

          return {
            event: RECORDING_SOCKET_EVENTS.failed,
            recording: await tx.roomRecording.findUniqueOrThrow({
              where: { id },
            }),
          };
        }

        if (current.status === RecordingStatus.PROCESSING) {
          return null;
        }
      }

      if (file.kind === 'invalid') {
        if (current.status === RecordingStatus.FAILED) {
          return null;
        }

        const updated = await tx.roomRecording.updateMany({
          where: { id, deletedAt: null, status: { in: LIVE_STATUSES } },
          data: failureData(state, file.reason),
        });

        if (updated.count === 0) {
          return null;
        }

        return {
          event: RECORDING_SOCKET_EVENTS.failed,
          recording: await tx.roomRecording.findUniqueOrThrow({
            where: { id },
          }),
        };
      }

      if (current.status === RecordingStatus.FAILED) {
        return null;
      }

      const updated = await tx.roomRecording.update({
        where: { id },
        data: {
          status: RecordingStatus.PROCESSING,
          egressId: current.egressId ?? (state.egressId || null),
          startedAt: current.startedAt ?? state.startedAt,
          endedAt: state.endedAt,
          duration: state.durationSeconds ?? current.duration,
        },
      });

      return {
        event:
          current.status === RecordingStatus.STARTING ||
          current.status === RecordingStatus.RECORDING
            ? RECORDING_SOCKET_EVENTS.stopped
            : null,
        recording: updated,
      };
    });

    if (outcome?.event) {
      this.publish(outcome.recording, outcome.event);
    }
  }

  private async fail(id: string, message: string): Promise<void> {
    try {
      await this.audio.stopAll(id);
    } catch (error) {
      this.logger.error(
        `Не удалось остановить аудиотреки записи ${id}: ${errorText(error)}`,
      );
    }

    const updated = await this.prisma.roomRecording.updateMany({
      where: { id, deletedAt: null, status: { in: LIVE_STATUSES } },
      data: {
        status: RecordingStatus.FAILED,
        errorMessage: clip(message),
        completedAt: new Date(),
        endedAt: new Date(),
      },
    });

    if (updated.count === 0) {
      return;
    }

    const recording = await this.prisma.roomRecording.findUnique({
      where: { id },
    });

    if (recording?.livekitRoomName) {
      this.publish(recording, RECORDING_SOCKET_EVENTS.failed);
    }
  }

  private async lookupId(state: LiveKitEgressState): Promise<string | null> {
    if (state.egressId) {
      const byEgress = await this.prisma.roomRecording.findUnique({
        where: { egressId: state.egressId },
        select: { id: true },
      });

      if (byEgress) {
        return byEgress.id;
      }
    }

    if (state.recordingId && UUID_PATTERN.test(state.recordingId)) {
      const byId = await this.prisma.roomRecording.findUnique({
        where: { id: state.recordingId },
        select: { id: true, source: true },
      });

      if (byId?.source === RecordingSource.LIVEKIT_EGRESS) {
        return byId.id;
      }
    }

    if (state.roomName && UUID_PATTERN.test(state.roomName)) {
      const byRoom = await this.prisma.roomRecording.findFirst({
        where: {
          livekitRoomName: state.roomName,
          source: RecordingSource.LIVEKIT_EGRESS,
          deletedAt: null,
          status: { in: LIVE_STATUSES },
          OR: [{ egressId: null }, { egressId: state.egressId || undefined }],
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });

      return byRoom?.id ?? null;
    }

    return null;
  }

  private async attachEgressId(
    tx: Prisma.TransactionClient,
    current: { id: string; egressId: string | null },
    state: LiveKitEgressState,
  ): Promise<void> {
    if (current.egressId || !state.egressId) {
      return;
    }

    await tx.roomRecording.update({
      where: { id: current.id },
      data: { egressId: state.egressId },
    });
  }

  private queue(state: LiveKitEgressState): void {
    if (!state.egressId) {
      return;
    }

    this.pending.set(state.egressId, state);

    if (this.pending.size > 100) {
      const oldest = this.pending.keys().next().value;

      if (oldest) {
        this.pending.delete(oldest);
      }
    }
  }

  private async drain(egressId: string): Promise<void> {
    const state = this.pending.get(egressId);

    if (!state) {
      return;
    }

    this.pending.delete(egressId);
    await this.handleState(state);
  }

  private async stopQuiet(egressId: string): Promise<void> {
    try {
      await this.livekit.stop(egressId);
    } catch (error) {
      if (error instanceof LiveKitEgressError && error.finished) {
        return;
      }

      this.logger.warn(
        `Не удалось остановить Egress ${egressId}: ${errorText(error)}`,
      );
    }
  }

  private publish(
    recording: {
      id: string;
      roomId: string;
      livekitRoomName: string | null;
      status: RecordingStatus;
      startedAt: Date | null;
    },
    event: RecordingSocketEvent,
  ): void {
    if (!recording.livekitRoomName) {
      return;
    }

    this.events.recording(
      recording.livekitRoomName,
      event,
      signalOf(recording),
    );
  }

  private load(userId: number, id: string): Promise<RecordingView> {
    return this.prisma.roomRecording.findUniqueOrThrow({
      where: { id },
      include: includeFor(userId, new Date()),
    });
  }

  private loadView(userId: number, id: string) {
    return this.prisma.roomRecording.findUnique({
      where: { id },
      include: includeFor(userId, new Date()),
    });
  }

  private async lock(tx: Prisma.TransactionClient, id: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "room_recordings" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }
}

function includeFor(viewerId: number, now: Date) {
  return {
    room: {
      select: { id: true, name: true, ownerId: true, deletedAt: true },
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

function canView(recording: RecordingView, userId: number): boolean {
  if (recording.deletedAt || recording.room.deletedAt) {
    return false;
  }

  return (
    recording.createdById === userId ||
    recording.room.ownerId === userId ||
    recording.shares.length > 0
  );
}

function canManage(recording: RecordingView, userId: number): boolean {
  if (recording.deletedAt || recording.room.deletedAt) {
    return false;
  }

  return recording.createdById === userId || recording.room.ownerId === userId;
}

function signalOf(recording: {
  id: string;
  roomId: string;
  livekitRoomName: string | null;
  status: RecordingStatus;
  startedAt: Date | null;
}): RecordingSignal {
  return {
    recordingId: recording.id,
    conferenceId: recording.livekitRoomName ?? '',
    roomId: recording.roomId,
    status: recording.status,
    startedAt: recording.startedAt?.toISOString() ?? null,
  };
}

function forwardStatus(
  current: RecordingStatus,
  phase: LiveKitEgressPhase,
): RecordingStatus | null {
  if (phase === 'active' && current === RecordingStatus.STARTING) {
    return RecordingStatus.RECORDING;
  }

  if (
    phase === 'ending' &&
    (current === RecordingStatus.STARTING ||
      current === RecordingStatus.RECORDING ||
      current === RecordingStatus.STOPPING)
  ) {
    return RecordingStatus.PROCESSING;
  }

  return null;
}

function eventFor(
  from: RecordingStatus,
  to: RecordingStatus,
): RecordingSocketEvent | null {
  if (to === RecordingStatus.RECORDING && from === RecordingStatus.STARTING) {
    return RECORDING_SOCKET_EVENTS.started;
  }

  if (
    (to === RecordingStatus.STOPPING || to === RecordingStatus.PROCESSING) &&
    (from === RecordingStatus.STARTING || from === RecordingStatus.RECORDING)
  ) {
    return RECORDING_SOCKET_EVENTS.stopped;
  }

  if (to === RecordingStatus.READY) {
    return RECORDING_SOCKET_EVENTS.ready;
  }

  if (to === RecordingStatus.FAILED) {
    return RECORDING_SOCKET_EVENTS.failed;
  }

  return null;
}

function isFailure(phase: LiveKitEgressPhase): boolean {
  return phase === 'failed' || phase === 'aborted' || phase === 'limit';
}

function failureData(
  state: LiveKitEgressState,
  reason?: string,
): Prisma.RoomRecordingUpdateInput {
  return {
    status: RecordingStatus.FAILED,
    errorMessage: clip(
      reason ?? state.error ?? 'Запись LiveKit завершилась с ошибкой',
    ),
    completedAt: new Date(),
    endedAt: state.endedAt ?? new Date(),
    egressId: state.egressId || undefined,
  };
}

function clip(message: string): string {
  const cleaned = message.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();

  if (/bearer|api[_-]?secret|livekit_api/i.test(cleaned)) {
    return 'Ошибка LiveKit Egress';
  }

  return cleaned.slice(0, 500);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'неизвестная ошибка';
}
