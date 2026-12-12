import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { ParticipantInfo, TrackSource, WebhookEvent } from 'livekit-server-sdk';
import { ParticipantInfo_Kind } from '@livekit/protocol';
import {
  Prisma,
  RecordingAudioStatus,
  RecordingSource,
  RecordingStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { participantDisplayName } from '../conferences/dto/participant.dto.js';
import {
  LiveKitEgressError,
  LiveKitEgressService,
  mediaFileStartedAt,
  type LiveKitEgressPhase,
  type LiveKitEgressState,
} from '../media/livekit-egress.service.js';
import { LivekitService } from '../media/livekit.service.js';
import { UUID_PATTERN } from './recording.constants.js';
import {
  RecordingAudioTrackDto,
  RecordingAudioTrackListDto,
} from './dto/recording-audio-track.dto.js';
import { StorageService } from './storage.service.js';

const ACCEPTING_RECORDING: RecordingStatus[] = [
  RecordingStatus.STARTING,
  RecordingStatus.RECORDING,
];

const LIVE_AUDIO: RecordingAudioStatus[] = [
  RecordingAudioStatus.STARTING,
  RecordingAudioStatus.RECORDING,
  RecordingAudioStatus.STOPPING,
];

const TRACK_ID = /^[A-Za-z0-9_]{1,64}$/;
const AUDIO_LOST_AFTER_MS = 2 * 60_000;

type AudioRow = Prisma.RecordingAudioTrackGetPayload<{
  include: {
    participant: {
      include: { user: { select: { name: true; avatarUrl: true } } };
    };
  };
}>;

/**
 * Отдельный OGG на каждый опубликованный микрофон активной серверной записи.
 * Общий MP4 от этого не зависит. Mute не создаёт новую дорожку: нужен новый trackId.
 */
@Injectable()
export class RecordingAudioService {
  private readonly logger = new Logger(RecordingAudioService.name);
  private readonly launching = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly pending = new Map<string, LiveKitEgressState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Inject(forwardRef(() => LiveKitEgressService))
    private readonly egress: LiveKitEgressService,
    @Inject(forwardRef(() => LivekitService))
    private readonly livekit: LivekitService,
  ) {}

  async list(recordingId: string): Promise<RecordingAudioTrackListDto> {
    const rows = await this.prisma.recordingAudioTrack.findMany({
      where: { recordingId },
      include: {
        participant: {
          include: { user: { select: { name: true, avatarUrl: true } } },
        },
      },
      orderBy: [{ startedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });

    return { items: rows.map(toDto) };
  }

  /** Поднимает Egress для каждого уже опубликованного микрофона. */
  async syncTracks(recordingId: string): Promise<void> {
    const recording = await this.acceptingRecording(recordingId);

    if (!recording?.livekitRoomName) {
      return;
    }

    let participants: ParticipantInfo[];

    try {
      participants = await this.livekit.listParticipants(
        recording.livekitRoomName,
      );
    } catch (error) {
      this.logger.error(
        `Не удалось получить микрофоны записи ${recordingId}: ${errorText(error)}`,
      );
      return;
    }

    for (const trackId of microphoneTrackIds(participants)) {
      try {
        await this.startTrack(recordingId, trackId);
      } catch (error) {
        this.logger.error(
          `Не удалось запустить аудиотрек ${trackId}: ${errorText(error)}`,
        );
      }
    }
  }

  async startTrack(recordingId: string, trackId: string): Promise<void> {
    if (!TRACK_ID.test(trackId)) {
      return;
    }

    const recording = await this.acceptingRecording(recordingId);

    if (!recording?.livekitRoomName) {
      return;
    }

    const roomName = recording.livekitRoomName;
    const published = await this.findMicrophone(roomName, trackId);

    if (!published) {
      return;
    }

    const reserved = await this.reserve(
      { id: recording.id, livekitRoomName: roomName },
      published,
      trackId,
    );

    if (
      !reserved ||
      reserved.status !== RecordingAudioStatus.STARTING ||
      reserved.egressId ||
      this.launching.has(reserved.id)
    ) {
      return;
    }

    this.launching.add(reserved.id);
    let started: LiveKitEgressState | null = null;

    try {
      started = await this.egress.startAudioTrack(
        recording.livekitRoomName,
        recording.id,
        published.sessionId,
        trackId,
      );
      await this.rememberEgress(reserved.id, started);

      if (this.cancelled.has(reserved.id)) {
        await this.stopQuiet(started.egressId);
      }

      await this.drain(started.egressId);
    } catch (error) {
      if (started) {
        await this.stopQuiet(started.egressId);
      }

      await this.fail(reserved.id, 'Не удалось запустить аудиотрек');
      this.logger.error(
        `Не удалось запустить аудиотрек ${trackId} записи ${recordingId}: ${errorText(error)}`,
      );
    } finally {
      this.launching.delete(reserved.id);
      this.cancelled.delete(reserved.id);
    }
  }

  async stopTrack(audioTrackId: string): Promise<void> {
    this.cancelled.add(audioTrackId);
    const snapshot = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, audioTrackId);
      const current = await tx.recordingAudioTrack.findUnique({
        where: { id: audioTrackId },
      });

      if (!current || !LIVE_AUDIO.includes(current.status)) {
        return null;
      }

      if (
        current.status === RecordingAudioStatus.STARTING ||
        current.status === RecordingAudioStatus.RECORDING
      ) {
        await tx.recordingAudioTrack.update({
          where: { id: audioTrackId },
          data: { status: RecordingAudioStatus.STOPPING },
        });
      }

      return { egressId: current.egressId };
    });

    if (!snapshot?.egressId) {
      return;
    }

    try {
      await this.handleEgress(await this.egress.stop(snapshot.egressId));
    } catch (error) {
      if (!(error instanceof LiveKitEgressError && error.finished)) {
        this.logger.error(
          `Не удалось остановить аудиотрек ${audioTrackId}: ${errorText(error)}`,
        );
      }
    }
  }

  async stopAll(recordingId: string): Promise<void> {
    const rows = await this.prisma.recordingAudioTrack.findMany({
      where: { recordingId, status: { in: LIVE_AUDIO } },
      select: { id: true },
    });

    for (const row of rows) {
      await this.stopTrack(row.id);
    }
  }

  async onTrackPublished(event: WebhookEvent): Promise<void> {
    if (event.participant?.kind === ParticipantInfo_Kind.EGRESS) {
      return;
    }

    const trackId = event.track?.sid;
    const roomName = event.room?.name;

    if (
      !trackId ||
      event.track?.source !== TrackSource.MICROPHONE ||
      !roomName ||
      !UUID_PATTERN.test(roomName)
    ) {
      return;
    }

    const recording = await this.acceptingByRoom(roomName);

    if (!recording) {
      return;
    }

    await this.startTrack(recording.id, trackId);
  }

  async onTrackUnpublished(event: WebhookEvent): Promise<void> {
    const trackId = event.track?.sid;
    const roomName = event.room?.name;

    if (!trackId || !roomName) {
      return;
    }

    await this.stopPublished(roomName, { trackId });
  }

  async onParticipantLeft(event: WebhookEvent): Promise<void> {
    const sessionId = event.participant?.identity;
    const roomName = event.room?.name;

    if (
      !sessionId ||
      !roomName ||
      event.participant?.kind === ParticipantInfo_Kind.EGRESS
    ) {
      return;
    }

    await this.stopPublished(roomName, { sessionId });
  }

  async handleEgress(state: LiveKitEgressState): Promise<void> {
    const id = await this.lookupId(state);

    if (!id) {
      this.queue(state);
      return;
    }

    if (this.launching.has(id) && !state.egressId) {
      return;
    }

    if (isFailure(state.status)) {
      await this.fail(
        id,
        state.error ?? 'Аудиодорожка завершилась с ошибкой',
        state,
      );
      return;
    }

    if (state.status === 'complete') {
      await this.finishFromFile(id, state);
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const current = await tx.recordingAudioTrack.findUnique({
        where: { id },
      });

      if (!current || current.status === RecordingAudioStatus.READY) {
        return;
      }

      const next = forwardStatus(current.status, state.status);
      const data: Prisma.RecordingAudioTrackUpdateInput = {};

      if (!current.egressId && state.egressId) {
        data.egressId = state.egressId;
      }

      if (!current.startedAt && state.startedAt) {
        data.startedAt = state.startedAt;
      }

      if (state.endedAt && next === RecordingAudioStatus.STOPPING) {
        data.endedAt = state.endedAt;
      }

      if (next && next !== current.status) {
        data.status = next;
      }

      if (Object.keys(data).length > 0) {
        await tx.recordingAudioTrack.update({ where: { id }, data });
      }
    });
  }

  async reconcile(
    states: LiveKitEgressState[],
    now = new Date(),
  ): Promise<void> {
    const audioStates = states.filter((state) => state.audioFile);
    const open = await this.prisma.recordingAudioTrack.findMany({
      where: { status: { in: LIVE_AUDIO } },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const byEgress = new Map(
      audioStates
        .filter((state) => state.egressId)
        .map((state) => [state.egressId, state]),
    );

    for (const track of open) {
      if (this.launching.has(track.id)) {
        continue;
      }

      const state =
        (track.egressId ? byEgress.get(track.egressId) : undefined) ??
        audioStates.find(
          (item) =>
            item.audioFile?.recordingId === track.recordingId &&
            item.audioFile.trackId === track.trackId,
        ) ??
        null;

      if (state) {
        await this.handleEgress(state);
        continue;
      }

      const file = await this.storage.inspectAudioOgg(track.storageKey);

      if (file.kind === 'ready') {
        await this.markReady(track.id, file.fileSize, {
          startedAt: track.startedAt,
          endedAt: track.endedAt ?? now,
          duration: track.duration,
        });
        continue;
      }

      if (now.getTime() - track.updatedAt.getTime() < AUDIO_LOST_AFTER_MS) {
        continue;
      }

      await this.fail(track.id, 'Аудиодорожка не найдена в LiveKit Egress');
    }
  }

  private async reserve(
    recording: { id: string; livekitRoomName: string },
    published: { sessionId: string; participantId: string },
    trackId: string,
  ) {
    const storageKey = `${recording.id}/audio/${published.sessionId}-${trackId}.ogg`;

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "room_recordings" WHERE "id" = ${recording.id}::uuid FOR UPDATE`;
        const current = await tx.roomRecording.findUnique({
          where: { id: recording.id },
          select: { status: true, deletedAt: true, livekitRoomName: true },
        });

        if (
          !current ||
          current.deletedAt ||
          current.livekitRoomName !== recording.livekitRoomName ||
          !ACCEPTING_RECORDING.includes(current.status)
        ) {
          return null;
        }

        const existing = await tx.recordingAudioTrack.findUnique({
          where: {
            recordingId_trackId: { recordingId: recording.id, trackId },
          },
        });

        if (existing) {
          return existing;
        }

        return tx.recordingAudioTrack.create({
          data: {
            recordingId: recording.id,
            participantId: published.participantId,
            sessionId: published.sessionId,
            trackId,
            storageKey,
            status: RecordingAudioStatus.STARTING,
          },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return this.prisma.recordingAudioTrack.findUnique({
          where: {
            recordingId_trackId: { recordingId: recording.id, trackId },
          },
        });
      }

      throw error;
    }
  }

  private async findMicrophone(roomName: string, trackId: string) {
    const participants = await this.livekit.listParticipants(roomName);

    for (const participant of participants) {
      if (
        participant.kind === ParticipantInfo_Kind.EGRESS ||
        !UUID_PATTERN.test(participant.identity)
      ) {
        continue;
      }

      const track = participant.tracks.find(
        (item) =>
          item.sid === trackId && item.source === TrackSource.MICROPHONE,
      );

      if (!track) {
        continue;
      }

      const session = await this.prisma.conferenceParticipantSession.findUnique(
        {
          where: { id: participant.identity },
          select: {
            id: true,
            participantId: true,
            participant: { select: { conferenceId: true } },
          },
        },
      );

      if (!session || session.participant.conferenceId !== roomName) {
        return null;
      }

      return { sessionId: session.id, participantId: session.participantId };
    }

    return null;
  }

  private async acceptingRecording(recordingId: string) {
    return this.prisma.roomRecording.findFirst({
      where: {
        id: recordingId,
        deletedAt: null,
        source: RecordingSource.LIVEKIT_EGRESS,
        status: { in: ACCEPTING_RECORDING },
      },
      select: { id: true, livekitRoomName: true },
    });
  }

  private async acceptingByRoom(roomName: string) {
    return this.prisma.roomRecording.findFirst({
      where: {
        livekitRoomName: roomName,
        deletedAt: null,
        source: RecordingSource.LIVEKIT_EGRESS,
        status: { in: ACCEPTING_RECORDING },
      },
      select: { id: true },
    });
  }

  private async stopPublished(
    roomName: string,
    filter: { trackId: string } | { sessionId: string },
  ): Promise<void> {
    const rows = await this.prisma.recordingAudioTrack.findMany({
      where: {
        ...filter,
        status: { in: LIVE_AUDIO },
        recording: {
          livekitRoomName: roomName,
          deletedAt: null,
          source: RecordingSource.LIVEKIT_EGRESS,
        },
      },
      select: { id: true },
    });

    for (const row of rows) {
      await this.stopTrack(row.id);
    }
  }

  private async rememberEgress(
    id: string,
    state: LiveKitEgressState,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, id);
      const current = await tx.recordingAudioTrack.findUnique({
        where: { id },
      });

      if (!current || current.status === RecordingAudioStatus.READY) {
        return;
      }

      const data: Prisma.RecordingAudioTrackUpdateInput = {};

      if (!current.egressId && state.egressId) {
        data.egressId = state.egressId;
      }

      if (!current.startedAt && state.startedAt) {
        data.startedAt = state.startedAt;
      }

      if (
        current.status === RecordingAudioStatus.STARTING &&
        state.status === 'active'
      ) {
        data.status = RecordingAudioStatus.RECORDING;
      }

      if (Object.keys(data).length > 0) {
        await tx.recordingAudioTrack.update({ where: { id }, data });
      }
    });
  }

  private async finishFromFile(
    id: string,
    state: LiveKitEgressState,
  ): Promise<void> {
    const current = await this.prisma.recordingAudioTrack.findUnique({
      where: { id },
      select: { storageKey: true, status: true, updatedAt: true },
    });

    if (!current || current.status === RecordingAudioStatus.READY) {
      return;
    }

    const file = await this.storage.inspectAudioOgg(current.storageKey);

    if (file.kind === 'ready') {
      await this.markReady(id, file.fileSize, {
        startedAt: mediaFileStartedAt(
          state.startedAt,
          state.fileStartedAt ?? null,
        ),
        endedAt: state.endedAt ?? new Date(),
        duration: state.durationSecondsExact ?? null,
        egressId: state.egressId,
      });
      return;
    }

    if (file.kind === 'invalid') {
      await this.fail(id, file.reason, state);
      return;
    }

    if (
      current.status === RecordingAudioStatus.STOPPING &&
      Date.now() - current.updatedAt.getTime() >= AUDIO_LOST_AFTER_MS
    ) {
      await this.fail(
        id,
        'Файл аудиодорожки не появился после завершения Egress',
        state,
      );
      return;
    }

    if (current.status === RecordingAudioStatus.STOPPING) {
      return;
    }

    await this.prisma.recordingAudioTrack.updateMany({
      where: { id, status: { in: LIVE_AUDIO } },
      data: {
        status: RecordingAudioStatus.STOPPING,
        egressId: state.egressId || undefined,
        startedAt: state.startedAt ?? undefined,
        endedAt: state.endedAt ?? undefined,
        duration: state.durationSecondsExact ?? undefined,
      },
    });
  }

  private async markReady(
    id: string,
    fileSize: bigint,
    meta: {
      startedAt: Date | null;
      endedAt: Date | null;
      duration: number | null;
      egressId?: string;
    },
  ): Promise<void> {
    await this.prisma.recordingAudioTrack.updateMany({
      where: { id, status: { in: LIVE_AUDIO } },
      data: {
        status: RecordingAudioStatus.READY,
        fileSize,
        startedAt: meta.startedAt ?? undefined,
        endedAt: meta.endedAt ?? undefined,
        duration: meta.duration ?? undefined,
        egressId: meta.egressId || undefined,
        errorMessage: null,
      },
    });
  }

  private async fail(
    id: string,
    message: string,
    state?: LiveKitEgressState,
  ): Promise<void> {
    await this.prisma.recordingAudioTrack.updateMany({
      where: { id, status: { in: LIVE_AUDIO } },
      data: {
        status: RecordingAudioStatus.FAILED,
        errorMessage: clip(message),
        egressId: state?.egressId || undefined,
        startedAt: state?.startedAt ?? undefined,
        endedAt: state?.endedAt ?? new Date(),
        duration: state?.durationSecondsExact ?? undefined,
      },
    });
  }

  private async lookupId(state: LiveKitEgressState): Promise<string | null> {
    if (state.egressId) {
      const byEgress = await this.prisma.recordingAudioTrack.findUnique({
        where: { egressId: state.egressId },
        select: { id: true },
      });

      if (byEgress) {
        return byEgress.id;
      }
    }

    const audio = state.audioFile;

    if (!audio) {
      return null;
    }

    const byTrack = await this.prisma.recordingAudioTrack.findUnique({
      where: {
        recordingId_trackId: {
          recordingId: audio.recordingId,
          trackId: audio.trackId,
        },
      },
      select: { id: true, sessionId: true },
    });

    if (byTrack && byTrack.sessionId === audio.sessionId) {
      return byTrack.id;
    }

    return null;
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
    await this.handleEgress(state);
  }

  private async stopQuiet(egressId: string): Promise<void> {
    try {
      await this.egress.stop(egressId);
    } catch (error) {
      if (error instanceof LiveKitEgressError && error.finished) {
        return;
      }

      this.logger.warn(
        `Не удалось остановить аудио Egress ${egressId}: ${errorText(error)}`,
      );
    }
  }

  private async lock(tx: Prisma.TransactionClient, id: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "recording_audio_tracks" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }
}

function microphoneTrackIds(participants: ParticipantInfo[]): string[] {
  const ids: string[] = [];

  for (const participant of participants) {
    if (participant.kind === ParticipantInfo_Kind.EGRESS) {
      continue;
    }

    for (const track of participant.tracks) {
      if (track.source === TrackSource.MICROPHONE && track.sid) {
        ids.push(track.sid);
      }
    }
  }

  return ids;
}

function forwardStatus(
  current: RecordingAudioStatus,
  phase: LiveKitEgressPhase,
): RecordingAudioStatus | null {
  if (
    phase === 'active' &&
    (current === RecordingAudioStatus.STARTING ||
      current === RecordingAudioStatus.RECORDING)
  ) {
    return RecordingAudioStatus.RECORDING;
  }

  if (
    phase === 'ending' &&
    current !== RecordingAudioStatus.READY &&
    current !== RecordingAudioStatus.FAILED
  ) {
    return RecordingAudioStatus.STOPPING;
  }

  return null;
}

function isFailure(phase: LiveKitEgressPhase): boolean {
  return phase === 'failed' || phase === 'aborted' || phase === 'limit';
}

function toDto(row: AudioRow): RecordingAudioTrackDto {
  return {
    id: row.id,
    trackId: row.trackId,
    sessionId: row.sessionId,
    participant: {
      id: row.participantId,
      name: participantDisplayName(row.participant),
    },
    status: row.status,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    duration: row.duration,
    fileSize: row.fileSize === null ? null : row.fileSize.toString(),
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
