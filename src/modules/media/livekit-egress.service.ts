import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AudioChannel, AudioConfig, AudioRoute } from '@livekit/protocol';
import {
  DirectFileOutput,
  EgressClient,
  EgressInfo,
  EgressStatus,
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptionsPreset,
  FileOutput,
  MediaSource,
  Output,
  ServerError,
  StartEgressRequest,
  TemplateSource,
} from 'livekit-server-sdk';
import {
  RECORDING_DURATION_MAX_SECONDS,
  UUID_PATTERN,
} from '../recordings/recording.constants.js';
import type { RecordingQuality } from '../../config/recordings.config.js';
import {
  isLivekitNotFound,
  LivekitService,
  livekitErrorMessage,
} from './livekit.service.js';

const EGRESS_TIMEOUT_SECONDS = 15;
const RECORDING_FILE =
  /(?:^|\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.mp4$/i;
const AUDIO_FILE =
  /(?:^|\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/audio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([A-Za-z0-9_]{1,64})\.ogg$/i;

export type LiveKitEgressPhase =
  | 'starting'
  | 'active'
  | 'ending'
  | 'complete'
  | 'failed'
  | 'aborted'
  | 'limit';

/** Состояние Egress без путей, которые пришли от сервера: id записи берётся только из нашего имени файла. */
export interface AudioEgressFile {
  recordingId: string;
  sessionId: string;
  trackId: string;
}

export interface LiveKitEgressState {
  egressId: string;
  roomName: string;
  recordingId: string | null;
  /** Заполнен только у отдельной аудиодорожки. У общего MP4 остаётся пустым. */
  audioFile?: AudioEgressFile | null;
  status: LiveKitEgressPhase;
  error: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
  /// Начало медиа в файле. У EgressInfo.startedAt это старт процесса, он бывает раньше.
  fileStartedAt?: Date | null;
  durationSeconds: number | null;
  /** Дробные секунды из метаданных Egress. Нужны для выравнивания аудио относительно MP4. */
  durationSecondsExact?: number | null;
}

/**
 * Профили общего MP4. Числа совпадают с applyPreset в LiveKit Egress:
 * H264_1080P_30 — 1920×1080, 30 fps; H264_720P_30 — 1280×720, 30 fps.
 * На отдельные OGG-дорожки эти пресеты не ставятся.
 */
export const COMPOSITE_RECORDING_PROFILES = {
  '720p': {
    preset: EncodingOptionsPreset.H264_720P_30,
    width: 1280,
    height: 720,
    fps: 30,
  },
  '1080p': {
    preset: EncodingOptionsPreset.H264_1080P_30,
    width: 1920,
    height: 1080,
    fps: 30,
  },
} as const satisfies Record<
  RecordingQuality,
  {
    preset: EncodingOptionsPreset;
    width: number;
    height: number;
    fps: number;
  }
>;

export function compositeRecordingProfile(quality: RecordingQuality) {
  return COMPOSITE_RECORDING_PROFILES[quality];
}

export class LiveKitEgressError extends Error {
  constructor(
    message: string,
    readonly unavailable: boolean,
    readonly finished: boolean,
  ) {
    super(message);
    this.name = 'LiveKitEgressError';
  }
}

/**
 * Room Composite Egress: участники, общий звук и опубликованная демонстрация экрана.
 * Общий MP4 кодируется пресетом RECORDING_QUALITY, по умолчанию 1080p.
 * Отдельные OGG микрофонов этот пресет не используют.
 * Файл пишет сам Egress, этот класс только вызывает API.
 */
@Injectable()
export class LiveKitEgressService {
  private readonly logger = new Logger(LiveKitEgressService.name);
  private readonly client: EgressClient;
  private readonly outputDir: string;
  private readonly compositePreset: EncodingOptionsPreset;

  constructor(
    configService: ConfigService,
    private readonly livekit: LivekitService,
  ) {
    this.outputDir = configService.getOrThrow<string>(
      'recordings.egressOutputDir',
    );
    this.compositePreset = compositeRecordingProfile(
      configService.getOrThrow<RecordingQuality>('recordings.quality'),
    ).preset;
    this.client = new EgressClient(
      configService.getOrThrow<string>('livekit.apiUrl'),
      configService.getOrThrow<string>('livekit.apiKey'),
      configService.getOrThrow<string>('livekit.apiSecret'),
      { requestTimeout: EGRESS_TIMEOUT_SECONDS, failover: false },
    );
  }

  async roomExists(roomName: string): Promise<boolean> {
    if (!UUID_PATTERN.test(roomName)) {
      return false;
    }

    try {
      return (await this.livekit.getRoom(roomName)) !== null;
    } catch (error) {
      if (isLivekitNotFound(error)) {
        return false;
      }

      throw this.wrap(error);
    }
  }

  /** Запускает запись медиакомнаты. `recordingId` входит в имя файла и не берётся из запроса клиента. */
  async startRoomComposite(
    roomName: string,
    recordingId: string,
  ): Promise<LiveKitEgressState> {
    if (!UUID_PATTERN.test(roomName) || !UUID_PATTERN.test(recordingId)) {
      throw new LiveKitEgressError('Некорректная медиакомната', false, false);
    }

    const filepath = `${this.outputDir}/${recordingId}.mp4`;

    try {
      const info = await this.client.startEgress(
        new StartEgressRequest({
          roomName,
          source: {
            case: 'template',
            value: new TemplateSource({
              layout: 'grid',
              audioOnly: false,
              videoOnly: false,
            }),
          },
          encoding: {
            case: 'preset',
            value: this.compositePreset,
          },
          outputs: [
            new Output({
              config: {
                case: 'file',
                value: new FileOutput({
                  fileType: EncodedFileType.MP4,
                  filepath,
                  disableManifest: true,
                }),
              },
            }),
          ],
        }),
      );

      return toEgressState(info, recordingId);
    } catch (error) {
      if (!isUnimplemented(error)) {
        throw this.wrap(error);
      }

      this.logger.warn(
        'LiveKit не поддерживает StartEgress, используется StartRoomCompositeEgress',
      );
    }

    try {
      const info = await this.client.startRoomCompositeEgress(
        roomName,
        new EncodedFileOutput({
          fileType: EncodedFileType.MP4,
          filepath,
          disableManifest: true,
        }),
        {
          layout: 'grid',
          encodingOptions: this.compositePreset,
          audioOnly: false,
          videoOnly: false,
        },
      );

      return toEgressState(info, recordingId);
    } catch (error) {
      throw this.wrap(error);
    }
  }

  /**
   * Пишет один микрофон в OGG без перекодирования.
   * `EncodingOptionsPreset.PASSTHROUGH` нет в установленном `@livekit/protocol` 1.46.6,
   * поэтому используется `startTrackEgress`. Если пресет появится в SDK, сначала пробуется `startEgress`.
   */
  async startAudioTrack(
    roomName: string,
    recordingId: string,
    sessionId: string,
    trackId: string,
  ): Promise<LiveKitEgressState> {
    if (
      !UUID_PATTERN.test(roomName) ||
      !UUID_PATTERN.test(recordingId) ||
      !UUID_PATTERN.test(sessionId) ||
      !/^[A-Za-z0-9_]{1,64}$/.test(trackId)
    ) {
      throw new LiveKitEgressError('Некорректный аудиотрек', false, false);
    }

    const filepath = `${this.outputDir}/${recordingId}/audio/${sessionId}-${trackId}.ogg`;
    const passthrough = (
      EncodingOptionsPreset as unknown as Record<string, number | undefined>
    ).PASSTHROUGH;

    if (passthrough !== undefined) {
      try {
        const info = await this.client.startEgress(
          new StartEgressRequest({
            roomName,
            source: {
              case: 'media',
              value: new MediaSource({
                audio: new AudioConfig({
                  captureAll: false,
                  routes: [
                    new AudioRoute({
                      match: { case: 'trackId', value: trackId },
                      channel: AudioChannel.BOTH,
                    }),
                  ],
                }),
              }),
            },
            encoding: { case: 'preset', value: passthrough },
            outputs: [
              new Output({
                config: {
                  case: 'file',
                  value: new FileOutput({
                    filepath,
                    disableManifest: true,
                  }),
                },
              }),
            ],
          }),
        );

        return toEgressState(info);
      } catch (error) {
        if (!isUnimplemented(error)) {
          throw this.wrap(error);
        }

        this.logger.warn(
          'LiveKit не поддерживает passthrough StartEgress, используется StartTrackEgress',
        );
      }
    }

    try {
      const info = await this.client.startTrackEgress(
        roomName,
        new DirectFileOutput({ filepath, disableManifest: true }),
        trackId,
      );

      return toEgressState(info);
    } catch (error) {
      throw this.wrap(error);
    }
  }

  async stop(egressId: string): Promise<LiveKitEgressState> {
    try {
      return toEgressState(await this.client.stopEgress(egressId));
    } catch (error) {
      throw this.wrap(error);
    }
  }

  async list(): Promise<LiveKitEgressState[]> {
    try {
      const items = await this.client.listEgress();

      return items.map((info) => toEgressState(info));
    } catch (error) {
      throw this.wrap(error);
    }
  }

  private wrap(error: unknown): LiveKitEgressError {
    if (error instanceof LiveKitEgressError) {
      return error;
    }

    const finished =
      isLivekitNotFound(error) ||
      (error instanceof ServerError &&
        (error.code === 'failed_precondition' || error.status === 412));

    return new LiveKitEgressError(
      livekitErrorMessage(error),
      !finished,
      finished,
    );
  }
}

export function toEgressState(
  info: EgressInfo,
  knownRecordingId?: string,
): LiveKitEgressState {
  const paths = collectPaths(info);
  const recordingId =
    knownRecordingId ??
    paths.map(recordingIdFromPath).find((id): id is string => id !== null) ??
    null;
  const audioFile =
    paths
      .map(audioFileFromPath)
      .find((file): file is AudioEgressFile => file !== null) ?? null;
  const file = info.fileResults?.[0];
  const durationNanos = file?.duration;

  return {
    egressId: info.egressId,
    roomName: info.roomName,
    recordingId: audioFile ? null : recordingId,
    audioFile,
    status: phaseOf(info.status),
    error: diagnostic(info.error, info.details),
    startedAt: dateFromNanos(info.startedAt) ?? dateFromNanos(file?.startedAt),
    endedAt: dateFromNanos(info.endedAt) ?? dateFromNanos(file?.endedAt),
    fileStartedAt: dateFromNanos(file?.startedAt),
    durationSeconds:
      secondsFromNanos(durationNanos) ??
      secondsBetween(info.startedAt, info.endedAt),
    durationSecondsExact:
      secondsExact(durationNanos) ??
      secondsExactBetween(info.startedAt, info.endedAt),
  };
}

function phaseOf(status: EgressStatus): LiveKitEgressPhase {
  switch (status) {
    case EgressStatus.EGRESS_STARTING:
      return 'starting';
    case EgressStatus.EGRESS_ACTIVE:
      return 'active';
    case EgressStatus.EGRESS_ENDING:
      return 'ending';
    case EgressStatus.EGRESS_COMPLETE:
      return 'complete';
    case EgressStatus.EGRESS_ABORTED:
      return 'aborted';
    case EgressStatus.EGRESS_LIMIT_REACHED:
      return 'limit';
    default:
      return 'failed';
  }
}

function collectPaths(info: EgressInfo): string[] {
  const paths: string[] = [];

  for (const file of info.fileResults ?? []) {
    if (file.filename) {
      paths.push(file.filename);
    }

    if (file.location) {
      paths.push(file.location);
    }
  }

  const request = info.request;

  if (request?.case === 'egress') {
    for (const output of request.value.outputs ?? []) {
      if (output.config.case === 'file' && output.config.value.filepath) {
        paths.push(output.config.value.filepath);
      }
    }
  }

  if (request?.case === 'track' && request.value.output.case === 'file') {
    if (request.value.output.value.filepath) {
      paths.push(request.value.output.value.filepath);
    }
  }

  if (request?.case === 'roomComposite') {
    if (
      request.value.output.case === 'file' &&
      request.value.output.value.filepath
    ) {
      paths.push(request.value.output.value.filepath);
    }

    for (const file of request.value.fileOutputs ?? []) {
      if (file.filepath) {
        paths.push(file.filepath);
      }
    }
  }

  return paths;
}

function recordingIdFromPath(value: string): string | null {
  return RECORDING_FILE.exec(value.replaceAll('\\', '/'))?.[1] ?? null;
}

function audioFileFromPath(value: string): AudioEgressFile | null {
  const match = AUDIO_FILE.exec(value.replaceAll('\\', '/'));

  if (!match) {
    return null;
  }

  return {
    recordingId: match[1],
    sessionId: match[2],
    trackId: match[3],
  };
}

function diagnostic(
  error: string | undefined,
  details: string | undefined,
): string | null {
  const text = [error, details]
    .map((item) => item?.replace(/[\u0000-\u001F\u007F]/g, ' ').trim())
    .filter((item): item is string => Boolean(item))
    .join(': ');

  if (!text || /bearer|api[_-]?secret|livekit_api/i.test(text)) {
    return text ? 'Ошибка LiveKit Egress' : null;
  }

  return text.slice(0, 500);
}

/**
 * Момент t=0 внутри файла.
 * FileInfo.startedAt — когда в файл пошли медиаданные.
 * EgressInfo.startedAt — когда стартовал процесс, он может быть раньше и не совпадает с началом файла.
 * Если метки файла нет, подставлять оценку нельзя.
 */
export function mediaFileStartedAt(
  sessionStartedAt: Date | null,
  fileStartedAt: Date | null,
): Date | null {
  return fileStartedAt ?? sessionStartedAt;
}

function dateFromNanos(value: bigint | undefined): Date | null {
  if (value === undefined || value <= 0n) {
    return null;
  }

  const ms = Number(value / 1_000_000n);

  if (!Number.isSafeInteger(ms)) {
    return null;
  }

  const date = new Date(ms);

  return Number.isNaN(date.getTime()) ? null : date;
}

function secondsExact(value: bigint | undefined): number | null {
  if (value === undefined || value <= 0n) {
    return null;
  }

  const seconds = Number(value) / 1_000_000_000;

  if (
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds > RECORDING_DURATION_MAX_SECONDS
  ) {
    return null;
  }

  return seconds;
}

function secondsExactBetween(
  startedAt: bigint | undefined,
  endedAt: bigint | undefined,
): number | null {
  if (
    startedAt === undefined ||
    endedAt === undefined ||
    endedAt <= startedAt ||
    startedAt <= 0n
  ) {
    return null;
  }

  return secondsExact(endedAt - startedAt);
}

function secondsFromNanos(value: bigint | undefined): number | null {
  if (value === undefined || value <= 0n) {
    return null;
  }

  const seconds = Math.round(Number(value) / 1_000_000_000);

  if (!Number.isFinite(seconds) || seconds < 0) {
    return null;
  }

  return Math.min(seconds, RECORDING_DURATION_MAX_SECONDS);
}

function secondsBetween(
  startedAt: bigint | undefined,
  endedAt: bigint | undefined,
): number | null {
  if (
    startedAt === undefined ||
    endedAt === undefined ||
    endedAt <= startedAt ||
    startedAt <= 0n
  ) {
    return null;
  }

  return secondsFromNanos(endedAt - startedAt);
}

function isUnimplemented(error: unknown): boolean {
  return (
    error instanceof ServerError &&
    (error.code === 'unimplemented' || error.status === 501)
  );
}
