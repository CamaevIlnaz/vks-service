import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ParticipantInfo_Kind } from '@livekit/protocol';
import {
  AccessToken,
  EgressStatus,
  EncodingOptionsPreset,
  ServerError,
  TrackSource,
  type EgressInfo,
  type ParticipantInfo,
} from 'livekit-server-sdk';
import { io, type Socket } from 'socket.io-client';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AppModule } from '../src/app.module.js';
import { parseRecordingQuality } from '../src/config/recordings.config.js';
import { setupApp } from '../src/app.setup.js';
import {
  RecordingStatus,
  RoomStatus,
  RoomType,
  UserStatus,
} from '../src/generated/prisma/client.js';
import { LivekitService } from '../src/modules/media/livekit.service.js';
import {
  compositeRecordingProfile,
  LiveKitEgressService,
  mediaFileStartedAt,
  toEgressState,
  type LiveKitEgressState,
} from '../src/modules/media/livekit-egress.service.js';
import { EgressRecordingsService } from '../src/modules/recordings/egress-recordings.service.js';
import { RecordingAudioService } from '../src/modules/recordings/recording-audio.service.js';
import { RecordingTranscriptionService } from '../src/modules/recordings/recording-transcription.service.js';
import { RecordingsService } from '../src/modules/recordings/recordings.service.js';
import {
  isActiveJobState,
  isFinalAttempt,
} from '../src/modules/recordings/transcription-job.js';
import type { TranscriptionProgress } from '../src/modules/recordings/transcription-job.js';
import { timelineOffsetMs } from '../src/modules/recordings/transcript-timeline.js';
import {
  errorForStatus,
  parseWorkerTranscript,
  TranscriptionWorkerClient,
  TranscriptionWorkerError,
} from '../src/modules/recordings/transcription-worker.client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const EMAIL_DOMAIN = 'e2e-recordings.vks.test';
const PASSWORD = 'correct-horse-battery';

let app: NestFastifyApplication;
let prisma: PrismaService;
let recordings: RecordingsService;
let egressRecordings: EgressRecordingsService;
let egressApi: LiveKitEgressService;
let prefix: string;
let recordingsDir: string;
let baseUrl = '';
let previousDir: string | undefined;
let previousEgressDir: string | undefined;
let previousMax: string | undefined;
let ipCounter = 0;
let webhookDuringStart = false;
const sockets: Socket[] = [];
const mediaRooms = new Set<string>();
const egresses = new Map<string, LiveKitEgressState>();
const EVENT_TIMEOUT_MS = 3_000;

interface TestUser {
  id: number;
  name: string;
  email: string;
  auth: { authorization: string };
}

interface RecordingBody {
  id: string;
  title: string;
  status: string;
  source: string;
  mimeType: string;
  fileSize: number | null;
  duration: number | null;
  completedAt: string | null;
  room: { id: string; name: string };
  createdBy: { id: number; name: string; email: string };
  canEdit: boolean;
  canDownload: boolean;
  canShare: boolean;
  storageKey?: string;
}

function nextIp(): string {
  ipCounter += 1;
  return `10.62.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

function api(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  options: {
    headers?: Record<string, string>;
    payload?: object | Buffer;
  } = {},
) {
  return app.inject({
    method,
    url: `/${prefix}${url}`,
    remoteAddress: nextIp(),
    headers: options.headers,
    payload: options.payload,
  });
}

function messageOf(response: { json: () => { message?: unknown } }): string {
  const message = response.json().message;

  return Array.isArray(message) ? message.join(' ') : String(message ?? '');
}

function webm(size = 64): Buffer {
  const buffer = Buffer.alloc(size);
  buffer[0] = 0x1a;
  buffer[1] = 0x45;
  buffer[2] = 0xdf;
  buffer[3] = 0xa3;

  return buffer;
}

function mp4(): Buffer {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32BE(24, 0);
  buffer.write('ftyp', 4, 'ascii');
  buffer.write('mp42', 8, 'ascii');

  return buffer;
}

async function createUser(name: string): Promise<TestUser> {
  const email = `user-${randomUUID()}@${EMAIL_DOMAIN}`;
  const response = await api('POST', '/auth/register', {
    payload: { email, password: PASSWORD, name },
  });

  expect(response.statusCode, response.body).toBe(201);
  const body = response.json();

  return {
    id: body.user.id,
    name,
    email,
    auth: { authorization: `Bearer ${body.accessToken}` },
  };
}

async function createRoom(
  owner: TestUser,
  payload: { name?: string; accessType?: 'OPEN' | 'CLOSED' } = {},
) {
  const response = await api('POST', '/rooms', {
    headers: owner.auth,
    payload: { name: 'Комната', ...payload },
  });

  expect(response.statusCode, response.body).toBe(201);

  return response.json() as { id: string; name: string; slug: string };
}

async function addMember(owner: TestUser, roomId: string, userId: number) {
  const response = await api('POST', `/rooms/${roomId}/members`, {
    headers: owner.auth,
    payload: { userId },
  });

  expect(response.statusCode, response.body).toBe(201);
}

function recordingPayload(
  roomId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    roomId,
    title: 'Планёрка',
    mimeType: 'video/webm',
    ...overrides,
  };
}

async function createRecording(
  user: TestUser,
  roomId: string,
  overrides: Record<string, unknown> = {},
) {
  const response = await api('POST', '/recordings', {
    headers: user.auth,
    payload: recordingPayload(roomId, overrides),
  });

  expect(response.statusCode, response.body).toBe(201);

  return response.json() as RecordingBody;
}

function tokenOf(user: TestUser): string {
  return user.auth.authorization.replace(/^Bearer\s+/i, '');
}

function connect(user: TestUser): Promise<Socket> {
  const socket = io(`${baseUrl}/conferences`, {
    auth: { token: tokenOf(user) },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });
  sockets.push(socket);

  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function waitFor<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Не дождались события ${event}`)),
      EVENT_TIMEOUT_MS,
    );
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function joinConference(socket: Socket, slug: string) {
  const ack = (await socket
    .timeout(EVENT_TIMEOUT_MS)
    .emitWithAck('conference:join', {
      slug,
    })) as {
    conferenceId?: string;
    sessionId?: string;
    participantId?: string;
    error?: unknown;
  };

  expect(ack.error, JSON.stringify(ack)).toBeUndefined();

  return {
    conferenceId: ack.conferenceId as string,
    sessionId: ack.sessionId as string,
    participantId: ack.participantId as string,
  };
}

async function openCall(owner: TestUser) {
  const room = await createRoom(owner);
  const socket = await connect(owner);
  const joined = await joinConference(socket, room.slug);
  mediaRooms.add(joined.conferenceId);

  return {
    room,
    socket,
    conferenceId: joined.conferenceId,
    sessionId: joined.sessionId,
    participantId: joined.participantId,
  };
}

async function signWebhook(body: string): Promise<string> {
  const token = new AccessToken(
    process.env.LIVEKIT_API_KEY,
    process.env.LIVEKIT_API_SECRET,
    { ttl: 60 },
  );
  token.sha256 = createHash('sha256').update(body).digest('base64');

  return token.toJwt();
}

function egressEvent(
  event: string,
  state: LiveKitEgressState,
  id: string,
  durationSeconds = 95,
): string {
  const status = {
    starting: 'EGRESS_STARTING',
    active: 'EGRESS_ACTIVE',
    ending: 'EGRESS_ENDING',
    complete: 'EGRESS_COMPLETE',
    failed: 'EGRESS_FAILED',
    aborted: 'EGRESS_ABORTED',
    limit: 'EGRESS_LIMIT_REACHED',
  }[state.status];

  return JSON.stringify({
    event,
    id,
    createdAt: '1700000000',
    egressInfo: {
      egressId: state.egressId,
      roomName: state.roomName,
      status,
      fileResults: [
        {
          filename: `/recordings/${state.recordingId}.mp4`,
          duration: String(durationSeconds * 1_000_000_000),
          size: '32',
        },
      ],
    },
  });
}

function postWebhook(body: string, authorization?: string) {
  return app.inject({
    method: 'POST',
    url: `/${prefix}/media/livekit/webhook`,
    remoteAddress: nextIp(),
    headers: {
      'content-type': 'application/webhook+json',
      ...(authorization ? { authorization } : {}),
    },
    payload: body,
  });
}

function upload(
  user: TestUser,
  id: string,
  payload: Buffer,
  mime = 'video/webm;codecs=vp8,opus',
  duration = 12,
) {
  return api('PUT', `/recordings/${id}/file?duration=${duration}`, {
    headers: { ...user.auth, 'content-type': mime },
    payload,
  });
}

beforeAll(async () => {
  previousDir = process.env.RECORDINGS_DIR;
  previousEgressDir = process.env.LIVEKIT_EGRESS_DIR;
  previousMax = process.env.RECORDING_MAX_BYTES;
  recordingsDir = path.join(os.tmpdir(), `vks-recordings-${randomUUID()}`);
  process.env.RECORDINGS_DIR = recordingsDir;
  process.env.LIVEKIT_EGRESS_DIR = recordingsDir;
  process.env.RECORDING_MAX_BYTES = '2048';

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
    { rawBody: true },
  );
  await setupApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  prisma = app.get(PrismaService);
  recordings = app.get(RecordingsService);
  egressRecordings = app.get(EgressRecordingsService);
  egressApi = app.get(LiveKitEgressService);
  prefix = process.env.API_PREFIX!.replace(/^\/+|\/+$/g, '');
  const livekit = app.get(LivekitService);
  vi.spyOn(livekit, 'deleteRoom').mockResolvedValue(undefined);
  vi.spyOn(livekit, 'removeParticipant').mockResolvedValue(undefined);
  vi.spyOn(livekit, 'listParticipants').mockResolvedValue([]);
  vi.spyOn(livekit, 'listRooms').mockResolvedValue([]);
  vi.spyOn(livekit, 'getRoom').mockResolvedValue(null);
  vi.spyOn(egressApi, 'roomExists').mockImplementation(async (roomName) =>
    mediaRooms.has(roomName),
  );
  vi.spyOn(egressApi, 'startRoomComposite').mockImplementation(
    async (roomName, recordingId) => {
      const state: LiveKitEgressState = {
        egressId: `EG_${recordingId.replaceAll('-', '').slice(0, 16)}`,
        roomName,
        recordingId,
        status: 'active',
        error: null,
        startedAt: new Date('2026-12-11T12:00:00.000Z'),
        endedAt: null,
        durationSeconds: null,
      };
      egresses.set(state.egressId, state);

      if (webhookDuringStart) {
        const body = egressEvent(
          'egress_started',
          state,
          `early-${recordingId}`,
        );
        const response = await postWebhook(body, await signWebhook(body));
        expect(response.statusCode, response.body).toBe(200);
      }

      return state;
    },
  );
  vi.spyOn(egressApi, 'stop').mockImplementation(async (egressId) => {
    const current = egresses.get(egressId);

    if (!current) {
      throw new Error(`unknown egress ${egressId}`);
    }

    const next: LiveKitEgressState = {
      ...current,
      status: 'ending',
      endedAt: new Date('2026-12-11T12:05:00.000Z'),
    };
    egresses.set(egressId, next);

    return next;
  });
  vi.spyOn(egressApi, 'list').mockImplementation(async () => [
    ...egresses.values(),
  ]);
  vi.spyOn(egressApi, 'startAudioTrack').mockImplementation(
    async (roomName, recordingId, sessionId, trackId) => {
      const state: LiveKitEgressState = {
        egressId: `EGA_${trackId}`,
        roomName,
        recordingId: null,
        audioFile: { recordingId, sessionId, trackId },
        status: 'active',
        error: null,
        startedAt: new Date('2026-12-11T12:00:01.500Z'),
        endedAt: null,
        durationSeconds: null,
        durationSecondsExact: null,
      };
      egresses.set(state.egressId, state);

      return state;
    },
  );
});

afterAll(async () => {
  try {
    if (prisma) {
      for (const socket of sockets.splice(0)) {
        socket.disconnect();
      }

      await new Promise((resolve) => setTimeout(resolve, 100));

      const owned = { owner: { email: { endsWith: `@${EMAIL_DOMAIN}` } } };
      await prisma.roomRecording.deleteMany({
        where: {
          OR: [
            { createdBy: { email: { endsWith: `@${EMAIL_DOMAIN}` } } },
            { room: { owner: { email: { endsWith: `@${EMAIL_DOMAIN}` } } } },
          ],
        },
      });
      await prisma.conferenceParticipantSession.deleteMany({
        where: { participant: { conference: { room: owned } } },
      });
      await prisma.conferenceMessage.deleteMany({
        where: { conference: { room: owned } },
      });
      await prisma.conferenceParticipant.deleteMany({
        where: { conference: { room: owned } },
      });
      await prisma.conferenceDocument.deleteMany({
        where: { conference: { room: owned } },
      });
      await prisma.conference.deleteMany({ where: { room: owned } });
      await prisma.room.deleteMany({
        where: { owner: { email: { endsWith: `@${EMAIL_DOMAIN}` } } },
      });
      await prisma.user.deleteMany({
        where: { email: { endsWith: `@${EMAIL_DOMAIN}` } },
      });
    }
  } finally {
    await rm(recordingsDir, { recursive: true, force: true });

    if (previousDir === undefined) {
      delete process.env.RECORDINGS_DIR;
    } else {
      process.env.RECORDINGS_DIR = previousDir;
    }

    if (previousEgressDir === undefined) {
      delete process.env.LIVEKIT_EGRESS_DIR;
    } else {
      process.env.LIVEKIT_EGRESS_DIR = previousEgressDir;
    }

    if (previousMax === undefined) {
      delete process.env.RECORDING_MAX_BYTES;
    } else {
      process.env.RECORDING_MAX_BYTES = previousMax;
    }

    if (app) {
      await app.close();
    }
  }
});

describe('записи комнат', () => {
  it('требует access token и не пускает гостя', async () => {
    expect((await api('GET', '/recordings')).statusCode).toBe(401);
    expect(
      (
        await api('POST', '/recordings', {
          payload: recordingPayload(randomUUID()),
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await api('GET', `/recordings/${randomUUID()}/play`)).statusCode,
    ).toBe(401);
    expect(
      (await api('GET', `/recordings/${randomUUID()}/download`)).statusCode,
    ).toBe(401);
  });

  it('создаёт запись участника комнаты и хранит только метаданные', async () => {
    const owner = await createUser('Владелец');
    const room = await createRoom(owner, { name: 'Команда' });
    const response = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: recordingPayload(room.id, { title: '  Планёрка  ' }),
    });

    expect(response.statusCode, response.body).toBe(201);
    const created = response.json() as RecordingBody;

    expect(created).toMatchObject({
      title: 'Планёрка',
      status: 'UPLOADING',
      source: 'CLIENT',
      mimeType: 'video/webm',
      fileSize: null,
      duration: null,
      completedAt: null,
      room: { id: room.id, name: 'Команда' },
      createdBy: { id: owner.id, name: 'Владелец', email: owner.email },
      canEdit: true,
      canDownload: false,
      canShare: true,
    });
    expect(created.storageKey).toBeUndefined();

    const loaded = await api('GET', `/recordings/${created.id}`, {
      headers: owner.auth,
    });

    expect(loaded.statusCode).toBe(200);
    expect(loaded.json()).toMatchObject({ id: created.id, title: 'Планёрка' });
  });

  it('отклоняет чужие поля и пустое название', async () => {
    const owner = await createUser('Владелец');
    const room = await createRoom(owner);
    const base = recordingPayload(room.id);

    const blank = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: { ...base, title: '   ' },
    });
    const extra = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: { ...base, storageKey: 'secret.webm' },
    });
    const badMime = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: { ...base, mimeType: 'video/avi' },
    });

    expect(blank.statusCode).toBe(400);
    expect(messageOf(blank)).toContain('Название записи обязательно');
    expect(extra.statusCode).toBe(400);
    expect(messageOf(extra)).toContain('storageKey');
    expect(badMime.statusCode).toBe(400);
  });

  it('пускает в открытую комнату любого пользователя и скрывает закрытую от постороннего', async () => {
    const owner = await createUser('Владелец');
    const member = await createUser('Участник');
    const outsider = await createUser('Посторонний');
    const open = await createRoom(owner, { accessType: 'OPEN' });
    const closed = await createRoom(owner, {
      name: 'Закрытая',
      accessType: 'CLOSED',
    });
    await addMember(owner, closed.id, member.id);

    const byOutsider = await createRecording(outsider, open.id, {
      title: 'Открытая',
    });

    expect(byOutsider.createdBy.id).toBe(outsider.id);

    const memberRecording = await createRecording(member, closed.id);
    const denied = await api('POST', '/recordings', {
      headers: outsider.auth,
      payload: recordingPayload(closed.id),
    });
    const hidden = await api('GET', `/recordings/${memberRecording.id}`, {
      headers: outsider.auth,
    });

    expect(denied.statusCode).toBe(404);
    expect(hidden.statusCode).toBe(404);
    expect(
      (
        await api('GET', `/recordings/${memberRecording.id}`, {
          headers: owner.auth,
        })
      ).statusCode,
    ).toBe(200);
  });

  it('не создаёт запись в завершённой или истёкшей комнате', async () => {
    const owner = await createUser('Владелец');
    const ended = await createRoom(owner);
    const expired = await createRoom(owner);

    await prisma.room.update({
      where: { id: ended.id },
      data: { status: RoomStatus.ENDED },
    });
    await prisma.room.update({
      where: { id: expired.id },
      data: {
        type: RoomType.TEMPORARY,
        expiresAt: new Date('2020-01-01T00:00:00Z'),
      },
    });

    const endedResponse = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: recordingPayload(ended.id),
    });
    const expiredResponse = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: recordingPayload(expired.id),
    });

    expect(endedResponse.statusCode).toBe(410);
    expect(expiredResponse.statusCode).toBe(410);
  });

  it('сохраняет WebM потоком, отдаёт Range и не публикует файл', async () => {
    const owner = await createUser('Владелец');
    const stranger = await createUser('Чужой');
    const room = await createRoom(owner, { name: 'Эфир' });
    const created = await createRecording(owner, room.id, {
      title: 'Планёрка марта',
    });
    const file = webm(64);
    const uploaded = await upload(
      owner,
      created.id,
      file,
      'video/webm;codecs=vp8,opus',
      95,
    );

    expect(uploaded.statusCode, uploaded.body).toBe(200);
    expect(uploaded.json()).toMatchObject({
      id: created.id,
      status: 'READY',
      mimeType: 'video/webm',
      fileSize: file.length,
      duration: 95,
      canDownload: true,
    });
    expect(uploaded.json().completedAt).toEqual(expect.any(String));
    expect(uploaded.json().storageKey).toBeUndefined();

    const names = await readdir(recordingsDir);

    expect(names).toContain(`${created.id}.webm`);
    expect(names.some((name) => name.includes('Планёрка'))).toBe(false);

    const play = await api('GET', `/recordings/${created.id}/play`, {
      headers: owner.auth,
    });

    expect(play.statusCode).toBe(200);
    expect(play.headers['content-type']).toContain('video/webm');
    expect(play.headers['accept-ranges']).toBe('bytes');
    expect(play.headers['content-disposition']).toContain('inline');
    expect(play.headers['cache-control']).toContain('private');
    expect(play.rawPayload.equals(file)).toBe(true);

    const partial = await api('GET', `/recordings/${created.id}/play`, {
      headers: { ...owner.auth, range: 'bytes=0-3' },
    });

    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-range']).toBe(`bytes 0-3/${file.length}`);
    expect(partial.headers['content-length']).toBe('4');
    expect(partial.rawPayload.equals(file.subarray(0, 4))).toBe(true);

    const tail = await api('GET', `/recordings/${created.id}/play`, {
      headers: { ...owner.auth, range: 'bytes=-4' },
    });

    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload.equals(file.subarray(file.length - 4))).toBe(true);

    const missingRange = await api('GET', `/recordings/${created.id}/play`, {
      headers: { ...owner.auth, range: 'bytes=1000-1001' },
    });

    expect(missingRange.statusCode).toBe(416);
    expect(missingRange.headers['content-range']).toBe(
      `bytes */${file.length}`,
    );

    const download = await api('GET', `/recordings/${created.id}/download`, {
      headers: owner.auth,
    });

    expect(download.statusCode).toBe(200);
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(String(download.headers['content-disposition'])).toContain(
      "filename*=UTF-8''",
    );
    expect(download.rawPayload.equals(file)).toBe(true);

    expect(
      (
        await api('GET', `/recordings/${created.id}/download`, {
          headers: stranger.auth,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/uploads/${created.id}.webm` }))
        .statusCode,
    ).not.toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/storage/recordings/${created.id}.webm`,
        })
      ).statusCode,
    ).not.toBe(200);

    const second = await createRecording(owner, room.id);
    const notReady = await api('GET', `/recordings/${second.id}/play`, {
      headers: owner.auth,
    });

    expect(notReady.statusCode).toBe(409);
  });

  it('проверяет формат, пустой файл и слишком большой Content-Length', async () => {
    const owner = await createUser('Владелец');
    const room = await createRoom(owner);
    const created = await createRecording(owner, room.id);
    const wrongType = await upload(owner, created.id, mp4(), 'video/mp4', 3);

    expect(wrongType.statusCode).toBe(400);
    expect(messageOf(wrongType)).toContain('Content-Type');
    expect(
      (
        await api('GET', `/recordings/${created.id}`, { headers: owner.auth })
      ).json(),
    ).toMatchObject({ status: 'UPLOADING' });

    const plain = await api(
      'PUT',
      `/recordings/${created.id}/file?duration=3`,
      {
        headers: { ...owner.auth, 'content-type': 'text/plain' },
        payload: Buffer.from('this is not a video file!!'),
      },
    );

    expect(plain.statusCode).toBe(415);

    const invalid = await upload(
      owner,
      created.id,
      Buffer.alloc(32, 0x41),
      'video/webm',
      3,
    );

    expect(invalid.statusCode).toBe(400);
    expect(messageOf(invalid)).toContain('не соответствует формату');
    expect(
      (
        await api('GET', `/recordings/${created.id}`, { headers: owner.auth })
      ).json(),
    ).toMatchObject({ status: 'FAILED', canDownload: false });
    expect(await readdir(recordingsDir)).not.toContain(`${created.id}.webm`);
    expect(await readdir(recordingsDir)).not.toContain(`${created.id}.part`);

    const retry = await upload(owner, created.id, webm(), 'video/webm', 3);

    expect(retry.statusCode).toBe(409);

    const emptyTarget = await createRecording(owner, room.id);
    const empty = await upload(
      owner,
      emptyTarget.id,
      Buffer.alloc(0),
      'video/webm',
      1,
    );

    expect(empty.statusCode).toBe(400);
    expect(messageOf(empty)).toContain('Файл пуст');
    expect(
      (
        await api('GET', `/recordings/${emptyTarget.id}`, {
          headers: owner.auth,
        })
      ).json(),
    ).toMatchObject({ status: 'UPLOADING' });

    const hugeTarget = await createRecording(owner, room.id);
    const huge = await upload(
      owner,
      hugeTarget.id,
      Buffer.alloc(2049),
      'video/webm',
      1,
    );

    expect(huge.statusCode).toBe(413);
    expect(
      (
        await api('GET', `/recordings/${hugeTarget.id}`, {
          headers: owner.auth,
        })
      ).json(),
    ).toMatchObject({ status: 'UPLOADING' });

    const streamed = await createRecording(owner, room.id);
    const big = Buffer.alloc(2049);
    big[0] = 0x1a;
    big[1] = 0x45;
    big[2] = 0xdf;
    big[3] = 0xa3;

    await expect(
      recordings.upload(
        owner.id,
        streamed.id,
        Readable.from(big),
        'video/webm',
        undefined,
        4,
      ),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(
      await prisma.roomRecording.findUnique({ where: { id: streamed.id } }),
    ).toMatchObject({ status: RecordingStatus.FAILED, storageKey: null });

    const mp4Recording = await createRecording(owner, room.id, {
      mimeType: 'video/mp4',
      title: 'Ролик',
    });
    const mp4Upload = await upload(
      owner,
      mp4Recording.id,
      mp4(),
      'video/mp4',
      8,
    );

    expect(mp4Upload.statusCode, mp4Upload.body).toBe(200);
    expect(mp4Upload.json()).toMatchObject({
      status: 'READY',
      mimeType: 'video/mp4',
    });
    expect(await readdir(recordingsDir)).toContain(`${mp4Recording.id}.mp4`);
  });

  it('помечает прерванную загрузку как FAILED и стирает кусок файла', async () => {
    const owner = await createUser('Владелец');
    const room = await createRoom(owner);
    const created = await createRecording(owner, room.id);
    const stream = new Readable({
      read() {
        this.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
      },
    });

    await expect(
      recordings.upload(
        owner.id,
        created.id,
        stream,
        'video/webm',
        undefined,
        5,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      await prisma.roomRecording.findUnique({ where: { id: created.id } }),
    ).toMatchObject({ status: RecordingStatus.FAILED, storageKey: null });

    const names = await readdir(recordingsDir).catch(() => [] as string[]);

    expect(names).not.toContain(`${created.id}.part`);
    expect(names).not.toContain(`${created.id}.webm`);
  });

  it('фильтрует список и листает его курсором', async () => {
    const owner = await createUser('Владелец');
    const member = await createUser('Участник');
    const guest = await createUser('Гость');
    const room = await createRoom(owner, {
      name: 'Архив',
      accessType: 'CLOSED',
    });
    const other = await createRoom(owner, { name: 'Другая' });
    await addMember(owner, room.id, member.id);

    const older = await createRecording(member, room.id, {
      title: 'Старая планёрка',
    });
    const newer = await createRecording(owner, room.id, {
      title: 'Новая планёрка',
    });
    const shared = await createRecording(owner, other.id, {
      title: 'Совещание',
    });

    await prisma.roomRecording.update({
      where: { id: older.id },
      data: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    await prisma.roomRecording.update({
      where: { id: newer.id },
      data: { createdAt: new Date('2026-03-01T00:00:00.000Z') },
    });
    await prisma.roomRecording.update({
      where: { id: shared.id },
      data: { createdAt: new Date('2026-02-01T00:00:00.000Z') },
    });

    const share = await api('POST', `/recordings/${shared.id}/shares`, {
      headers: owner.auth,
      payload: { userId: guest.id },
    });

    expect(share.statusCode, share.body).toBe(201);

    const mine = await api('GET', '/recordings?scope=mine', {
      headers: owner.auth,
    });
    const all = await api('GET', '/recordings?scope=all', {
      headers: owner.auth,
    });
    const memberList = await api('GET', `/recordings?roomId=${room.id}`, {
      headers: member.auth,
    });
    const guestList = await api('GET', '/recordings?scope=shared', {
      headers: guest.auth,
    });
    const search = await api(
      'GET',
      `/recordings?search=${encodeURIComponent('план')}`,
      { headers: owner.auth },
    );
    const period = await api(
      'GET',
      '/recordings?from=2026-01-15T00:00:00Z&to=2026-02-15T00:00:00Z',
      { headers: owner.auth },
    );
    const byRoom = await api('GET', `/recordings?roomId=${other.id}`, {
      headers: owner.auth,
    });

    expect(mine.json().items.map((item: RecordingBody) => item.id)).toEqual([
      newer.id,
      shared.id,
    ]);
    expect(all.json().items.map((item: RecordingBody) => item.id)).toEqual([
      newer.id,
      shared.id,
      older.id,
    ]);
    expect(
      memberList.json().items.map((item: RecordingBody) => item.id),
    ).toEqual([older.id]);
    expect(guestList.json().items).toEqual([
      expect.objectContaining({
        id: shared.id,
        canEdit: false,
        canDownload: false,
        canShare: false,
        room: { id: other.id, name: 'Другая' },
      }),
    ]);
    expect(
      search
        .json()
        .items.map((item: RecordingBody) => item.title)
        .sort(),
    ).toEqual(['Новая планёрка', 'Старая планёрка']);
    expect(period.json().items.map((item: RecordingBody) => item.id)).toEqual([
      shared.id,
    ]);
    expect(byRoom.json().items.map((item: RecordingBody) => item.id)).toEqual([
      shared.id,
    ]);

    const firstPage = await api('GET', '/recordings?limit=2', {
      headers: owner.auth,
    });
    const nextCursor = firstPage.json().nextCursor as string;
    const secondPage = await api(
      'GET',
      `/recordings?limit=2&cursor=${encodeURIComponent(nextCursor)}`,
      { headers: owner.auth },
    );
    const badCursor = await api('GET', '/recordings?cursor=%%%', {
      headers: owner.auth,
    });

    expect(
      firstPage.json().items.map((item: RecordingBody) => item.id),
    ).toEqual([newer.id, shared.id]);
    expect(secondPage.statusCode).toBe(200);
    expect(
      secondPage.json().items.map((item: RecordingBody) => item.id),
    ).toEqual([older.id]);
    expect(secondPage.json().nextCursor).toBeNull();
    expect(badCursor.statusCode).toBe(400);
  });

  it('делится записью, не открывая комнату, и отзывает доступ', async () => {
    const owner = await createUser('Владелец');
    const author = await createUser('Автор');
    const guest = await createUser('Зритель');
    const blocked = await createUser('Заблокированный');
    const room = await createRoom(owner, { accessType: 'CLOSED' });
    await addMember(owner, room.id, author.id);
    const created = await createRecording(author, room.id);
    const file = webm();
    expect((await upload(author, created.id, file)).statusCode).toBe(200);

    const roomBefore = await prisma.roomMember.count({
      where: { roomId: room.id },
    });
    const granted = await api('POST', `/recordings/${created.id}/shares`, {
      headers: author.auth,
      payload: { userId: guest.id, expiresAt: '2099-01-01T00:00:00Z' },
    });

    expect(granted.statusCode, granted.body).toBe(201);
    expect(granted.json()).toMatchObject({
      user: { id: guest.id, name: 'Зритель' },
      sharedById: author.id,
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    expect(await prisma.roomMember.count({ where: { roomId: room.id } })).toBe(
      roomBefore,
    );
    expect(
      (await api('GET', `/rooms/${room.id}`, { headers: guest.auth }))
        .statusCode,
    ).toBe(404);

    const play = await api('GET', `/recordings/${created.id}/play`, {
      headers: guest.auth,
    });

    expect(play.statusCode).toBe(200);
    expect(play.rawPayload.equals(file)).toBe(true);
    expect(
      (
        await api('PATCH', `/recordings/${created.id}`, {
          headers: guest.auth,
          payload: { title: 'Чужое' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await api('DELETE', `/recordings/${created.id}`, {
          headers: guest.auth,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await api('GET', `/recordings/${created.id}/shares`, {
          headers: guest.auth,
        })
      ).statusCode,
    ).toBe(403);

    const shares = await api('GET', `/recordings/${created.id}/shares`, {
      headers: owner.auth,
    });

    expect(shares.statusCode).toBe(200);
    expect(
      shares.json().items.map((item: { user: { id: number } }) => item.user.id),
    ).toEqual([guest.id]);

    expect(
      (
        await api('POST', `/recordings/${created.id}/shares`, {
          headers: owner.auth,
          payload: { userId: guest.id },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await api('POST', `/recordings/${created.id}/shares`, {
          headers: author.auth,
          payload: { userId: author.id },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await api('POST', `/recordings/${created.id}/shares`, {
          headers: author.auth,
          payload: { userId: owner.id },
        })
      ).statusCode,
    ).toBe(409);

    const past = await api('POST', `/recordings/${created.id}/shares`, {
      headers: author.auth,
      payload: { userId: blocked.id, expiresAt: '2020-01-01T00:00:00Z' },
    });

    expect(past.statusCode).toBe(400);
    expect(messageOf(past)).toContain('expiresAt должен быть в будущем');

    await prisma.user.update({
      where: { id: blocked.id },
      data: { status: UserStatus.BLOCKED },
    });

    const blockedShare = await api('POST', `/recordings/${created.id}/shares`, {
      headers: author.auth,
      payload: { userId: blocked.id },
    });
    const missing = await api('POST', `/recordings/${created.id}/shares`, {
      headers: author.auth,
      payload: { userId: 999_999_999 },
    });

    expect(blockedShare.statusCode).toBe(400);
    expect(missing.statusCode).toBe(404);

    await prisma.recordingShare.updateMany({
      where: { recordingId: created.id, userId: guest.id },
      data: { expiresAt: new Date('2020-01-01T00:00:00Z') },
    });

    expect(
      (
        await api('GET', `/recordings/${created.id}/download`, {
          headers: guest.auth,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await api('GET', '/recordings?scope=shared', { headers: guest.auth })
      ).json().items,
    ).toEqual([]);

    const renewed = await api('POST', `/recordings/${created.id}/shares`, {
      headers: owner.auth,
      payload: { userId: guest.id },
    });

    expect(renewed.statusCode, renewed.body).toBe(201);
    expect(
      (await api('GET', `/recordings/${created.id}`, { headers: guest.auth }))
        .statusCode,
    ).toBe(200);

    const revoked = await api(
      'DELETE',
      `/recordings/${created.id}/shares/${guest.id}`,
      { headers: author.auth },
    );

    expect(revoked.statusCode).toBe(204);
    expect(
      (
        await api('GET', `/recordings/${created.id}/download`, {
          headers: guest.auth,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await api('DELETE', `/recordings/${created.id}/shares/${guest.id}`, {
          headers: author.auth,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('даёт владельцу править и удалять чужую запись комнаты', async () => {
    const owner = await createUser('Владелец');
    const author = await createUser('Автор');
    const room = await createRoom(owner, { accessType: 'CLOSED' });
    await addMember(owner, room.id, author.id);
    const created = await createRecording(author, room.id, {
      title: 'Черновик',
    });
    const file = webm();

    expect((await upload(author, created.id, file)).statusCode).toBe(200);

    const renamed = await api('PATCH', `/recordings/${created.id}`, {
      headers: owner.auth,
      payload: { title: '  Итоги  ' },
    });

    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({
      title: 'Итоги',
      canEdit: true,
      canShare: true,
      canDownload: true,
    });

    const removed = await api('DELETE', `/recordings/${created.id}`, {
      headers: owner.auth,
    });

    expect(removed.statusCode).toBe(204);
    expect(
      (await api('GET', `/recordings/${created.id}`, { headers: author.auth }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await api('GET', `/recordings/${created.id}/play`, {
          headers: owner.auth,
        })
      ).statusCode,
    ).toBe(404);
    expect(await readdir(recordingsDir)).not.toContain(`${created.id}.webm`);
    expect(
      (await api('GET', '/recordings', { headers: owner.auth }))
        .json()
        .items.map((item: RecordingBody) => item.id),
    ).not.toContain(created.id);
  });

  it('закрывает зависшую загрузку и стирает файл уже удалённой записи', async () => {
    const owner = await createUser('Владелец');
    const room = await createRoom(owner);
    const abandoned = await createRecording(owner, room.id);

    await prisma.roomRecording.update({
      where: { id: abandoned.id },
      data: { createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    await mkdir(recordingsDir, { recursive: true });
    await writeFile(
      path.join(recordingsDir, `${abandoned.id}.part`),
      Buffer.from('partial'),
    );
    await recordings.cleanupStoredFiles();

    expect(
      await prisma.roomRecording.findUnique({ where: { id: abandoned.id } }),
    ).toMatchObject({ status: RecordingStatus.FAILED, storageKey: null });
    expect(await readdir(recordingsDir)).not.toContain(`${abandoned.id}.part`);

    const ready = await createRecording(owner, room.id);
    const file = webm();

    expect((await upload(owner, ready.id, file)).statusCode).toBe(200);
    await prisma.roomRecording.update({
      where: { id: ready.id },
      data: { deletedAt: new Date(), storageKey: `${ready.id}.webm` },
    });
    await recordings.cleanupStoredFiles();

    expect(
      await prisma.roomRecording.findUnique({ where: { id: ready.id } }),
    ).toMatchObject({ storageKey: null });
    expect(await readdir(recordingsDir)).not.toContain(`${ready.id}.webm`);
  });
});

describe('серверная запись LiveKit Egress', () => {
  function serverPayload(roomId: string, title = 'Серверная запись') {
    return { roomId, title, source: 'LIVEKIT_EGRESS' };
  }

  it('не запускает запись без активной конференции и без медиакомнаты', async () => {
    const owner = await createUser('Организатор');
    const room = await createRoom(owner);
    const missing = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(room.id),
    });

    expect(missing.statusCode, missing.body).toBe(409);
    expect(messageOf(missing)).toContain('активной конференции');

    const call = await openCall(owner);
    mediaRooms.delete(call.conferenceId);
    const offline = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(call.room.id, 'Без медиа'),
    });

    expect(offline.statusCode, offline.body).toBe(409);
    expect(messageOf(offline)).toContain('Медиакомната');
    expect(
      await prisma.roomRecording.findFirst({
        where: { roomId: call.room.id, title: 'Без медиа' },
      }),
    ).toMatchObject({
      status: RecordingStatus.FAILED,
      source: 'LIVEKIT_EGRESS',
    });
  });

  it('запускает одну запись конференции и отклоняет вторую', async () => {
    const owner = await createUser('Организатор');
    const call = await openCall(owner);
    const indicator = waitFor<{
      recordingId: string;
      conferenceId: string;
      roomId: string;
      status: string;
    }>(call.socket, 'recording:started');
    const created = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(call.room.id),
    });

    expect(created.statusCode, created.body).toBe(201);
    const body = created.json() as RecordingBody;
    expect(body).toMatchObject({
      source: 'LIVEKIT_EGRESS',
      status: 'RECORDING',
      mimeType: 'video/mp4',
      canEdit: true,
      canDownload: false,
      canShare: true,
    });
    expect(await indicator).toMatchObject({
      recordingId: body.id,
      conferenceId: call.conferenceId,
      roomId: call.room.id,
      status: 'RECORDING',
    });

    const row = await prisma.roomRecording.findUniqueOrThrow({
      where: { id: body.id },
    });
    expect(row.livekitRoomName).toBe(call.conferenceId);
    expect(row.livekitRoomName).not.toBe(call.room.id);
    expect(row.egressId).toBeTruthy();

    const participant = await createUser('Участник');
    const joinedLater = await connect(participant);
    const current = waitFor<{ recordingId: string; status: string }>(
      joinedLater,
      'recording:started',
    );
    await joinConference(joinedLater, call.room.slug);
    expect(await current).toMatchObject({
      recordingId: body.id,
      status: 'RECORDING',
    });

    const duplicate = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(call.room.id, 'Вторая'),
    });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect(messageOf(duplicate)).toContain('уже идёт');

    const race = await openCall(owner);
    const [first, second] = await Promise.all([
      api('POST', '/recordings', {
        headers: owner.auth,
        payload: serverPayload(race.room.id, 'Гонка 1'),
      }),
      api('POST', '/recordings', {
        headers: owner.auth,
        payload: serverPayload(race.room.id, 'Гонка 2'),
      }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
  });

  it('принимает webhook раньше сохранения egressId, затем отдаёт MP4 и доступ', async () => {
    webhookDuringStart = true;
    const owner = await createUser('Автор');
    const guest = await createUser('Зритель');

    try {
      const call = await openCall(owner);
      const created = await api('POST', '/recordings', {
        headers: owner.auth,
        payload: serverPayload(call.room.id, 'Планёрка'),
      });

      expect(created.statusCode, created.body).toBe(201);
      const body = created.json() as RecordingBody;
      const row = await prisma.roomRecording.findUniqueOrThrow({
        where: { id: body.id },
      });
      expect(row.egressId).toMatch(/^EG_/);

      const file = mp4();
      await mkdir(recordingsDir, { recursive: true });
      await writeFile(path.join(recordingsDir, `${body.id}.mp4`), file);
      const readyEvent = waitFor(call.socket, 'recording:ready');
      const complete: LiveKitEgressState = {
        egressId: row.egressId!,
        roomName: call.conferenceId,
        recordingId: body.id,
        status: 'complete',
        error: null,
        startedAt: row.startedAt,
        endedAt: new Date('2026-12-11T12:05:00.000Z'),
        durationSeconds: 95,
      };
      const payload = egressEvent('egress_ended', complete, `ended-${body.id}`);
      const webhook = await postWebhook(payload, await signWebhook(payload));
      expect(webhook.statusCode, webhook.body).toBe(200);
      await readyEvent;

      const again = await postWebhook(
        egressEvent('egress_ended', complete, `ended-again-${body.id}`),
        await signWebhook(
          egressEvent('egress_ended', complete, `ended-again-${body.id}`),
        ),
      );
      expect(again.statusCode).toBe(200);

      const unsigned = await postWebhook(
        egressEvent('egress_ended', complete, `bad-${body.id}`),
      );
      expect(unsigned.statusCode).toBe(401);

      const ready = await api('GET', `/recordings/${body.id}`, {
        headers: owner.auth,
      });
      expect(ready.json()).toMatchObject({
        status: 'READY',
        source: 'LIVEKIT_EGRESS',
        mimeType: 'video/mp4',
        fileSize: file.length,
        duration: 95,
        canDownload: true,
      });

      const play = await api('GET', `/recordings/${body.id}/play`, {
        headers: owner.auth,
      });
      expect(play.statusCode, play.body).toBe(200);
      expect(play.headers['accept-ranges']).toBe('bytes');
      expect(Buffer.from(play.rawPayload)).toEqual(file);

      const shared = await api('POST', `/recordings/${body.id}/shares`, {
        headers: owner.auth,
        payload: { userId: guest.id },
      });
      expect(shared.statusCode, shared.body).toBe(201);
      expect(
        await prisma.roomMember.count({ where: { roomId: call.room.id } }),
      ).toBe(0);
      const download = await api('GET', `/recordings/${body.id}/download`, {
        headers: guest.auth,
      });
      expect(download.statusCode).toBe(200);
      expect(Buffer.from(download.rawPayload)).toEqual(file);
      expect(
        (
          await api('GET', `/recordings?roomId=${call.room.id}`, {
            headers: guest.auth,
          })
        ).json().items,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: body.id, source: 'LIVEKIT_EGRESS' }),
        ]),
      );
    } finally {
      webhookDuringStart = false;
    }
  });

  it('останавливает Egress повторно и при завершении конференции', async () => {
    const owner = await createUser('Организатор');
    const call = await openCall(owner);
    const created = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(call.room.id),
    });
    const body = created.json() as RecordingBody;
    const stopped = waitFor(call.socket, 'recording:stopped');
    const first = await api('POST', `/recordings/${body.id}/stop`, {
      headers: owner.auth,
    });
    const second = await api('POST', `/recordings/${body.id}/stop`, {
      headers: owner.auth,
    });

    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    expect(['STOPPING', 'PROCESSING']).toContain(first.json().status);
    await stopped;
    expect(vi.mocked(egressApi.stop).mock.calls.length).toBeGreaterThan(0);

    const another = await openCall(owner);
    const next = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(another.room.id, 'До конца'),
    });
    expect(next.statusCode, next.body).toBe(201);
    const end = await api('POST', `/conferences/${another.conferenceId}/end`, {
      headers: owner.auth,
    });
    expect(end.statusCode, end.body).toBe(200);
    expect(
      await prisma.roomRecording.findUniqueOrThrow({
        where: { id: next.json().id },
      }),
    ).toMatchObject({
      status: expect.stringMatching(/STOPPING|PROCESSING/),
    });
  });

  it('восстанавливает статус после перезапуска и закрывает потерянную запись', async () => {
    const owner = await createUser('Организатор');
    const call = await openCall(owner);
    const created = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(call.room.id, 'После рестарта'),
    });
    const body = created.json() as RecordingBody;
    const row = await prisma.roomRecording.findUniqueOrThrow({
      where: { id: body.id },
    });
    const state = egresses.get(row.egressId!);
    egresses.set(row.egressId!, {
      ...state!,
      status: 'complete',
      durationSeconds: 40,
      endedAt: new Date('2026-12-11T12:10:00.000Z'),
    });
    await mkdir(recordingsDir, { recursive: true });
    await writeFile(path.join(recordingsDir, `${body.id}.mp4`), mp4());
    await egressRecordings.reconcile();

    expect(
      await prisma.roomRecording.findUnique({ where: { id: body.id } }),
    ).toMatchObject({ status: RecordingStatus.READY, duration: 40 });

    const lostCall = await openCall(owner);
    const lost = await api('POST', '/recordings', {
      headers: owner.auth,
      payload: serverPayload(lostCall.room.id, 'Потеряна'),
    });
    const lostBody = lost.json() as RecordingBody;
    const lostRow = await prisma.roomRecording.findUniqueOrThrow({
      where: { id: lostBody.id },
    });
    egresses.delete(lostRow.egressId!);
    await prisma.$executeRaw`
      UPDATE "room_recordings"
      SET "updatedAt" = '2020-01-01T00:00:00Z'
      WHERE "id" = ${lostBody.id}::uuid
    `;
    await egressRecordings.reconcile();

    expect(
      await prisma.roomRecording.findUnique({ where: { id: lostBody.id } }),
    ).toMatchObject({
      status: RecordingStatus.FAILED,
      errorMessage: 'Запись не найдена в LiveKit Egress',
    });
  });
});

describe('аудиодорожки микрофонов', () => {
  function microphone(
    identity: string,
    trackId: string,
    source = TrackSource.MICROPHONE,
  ): ParticipantInfo {
    return {
      identity,
      kind: ParticipantInfo_Kind.STANDARD,
      tracks: [{ sid: trackId, source }],
    } as ParticipantInfo;
  }

  function ogg(): Buffer {
    const buffer = Buffer.alloc(32);
    buffer.write('OggS', 0, 'ascii');

    return buffer;
  }

  async function publishTrack(
    conferenceId: string,
    sessionId: string,
    trackId: string,
  ) {
    const body = JSON.stringify({
      event: 'track_published',
      id: `EV_pub_${trackId}`,
      createdAt: '1700000000',
      room: { sid: 'RM_test', name: conferenceId },
      participant: { sid: 'PA_test', identity: sessionId, kind: 'STANDARD' },
      track: { sid: trackId, source: 'MICROPHONE', type: 'AUDIO' },
    });

    return postWebhook(body, await signWebhook(body));
  }

  it('пишет микрофоны участников и не дублирует тот же trackId', async () => {
    const anna = await createUser('Анна');
    const boris = await createUser('Борис');
    const vera = await createUser('Вера');
    const call = await openCall(anna);
    const borisJoin = await joinConference(
      await connect(boris),
      call.room.slug,
    );
    const veraJoin = await joinConference(await connect(vera), call.room.slug);
    const livekit = app.get(LivekitService);
    const tracks = [
      microphone(call.sessionId, 'TR_anna'),
      microphone(borisJoin.sessionId, 'TR_boris'),
      microphone(veraJoin.sessionId, 'TR_vera'),
      microphone(call.sessionId, 'TR_screen', TrackSource.SCREEN_SHARE_AUDIO),
    ];
    vi.mocked(livekit.listParticipants).mockResolvedValue(tracks);
    vi.mocked(egressApi.startAudioTrack).mockClear();

    try {
      const created = await api('POST', '/recordings', {
        headers: anna.auth,
        payload: {
          roomId: call.room.id,
          title: 'Три микрофона',
          source: 'LIVEKIT_EGRESS',
        },
      });

      expect(created.statusCode, created.body).toBe(201);
      const recordingId = (created.json() as RecordingBody).id;
      const listed = await api(
        'GET',
        `/recordings/${recordingId}/audio-tracks`,
        {
          headers: anna.auth,
        },
      );

      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            trackId: 'TR_anna',
            sessionId: call.sessionId,
            participant: { id: call.participantId, name: 'Анна' },
            status: 'RECORDING',
          }),
          expect.objectContaining({
            trackId: 'TR_boris',
            participant: expect.objectContaining({ name: 'Борис' }),
          }),
          expect.objectContaining({ trackId: 'TR_vera' }),
        ]),
      );
      expect(listed.json().items).toHaveLength(3);
      expect(vi.mocked(egressApi.startAudioTrack)).toHaveBeenCalledTimes(3);

      await app.get(RecordingAudioService).syncTracks(recordingId);
      expect(vi.mocked(egressApi.startAudioTrack)).toHaveBeenCalledTimes(3);

      const gleb = await createUser('Глеб');
      const glebJoin = await joinConference(
        await connect(gleb),
        call.room.slug,
      );
      vi.mocked(livekit.listParticipants).mockResolvedValue([
        ...tracks,
        microphone(glebJoin.sessionId, 'TR_gleb'),
      ]);
      expect(
        (await publishTrack(call.conferenceId, glebJoin.sessionId, 'TR_gleb'))
          .statusCode,
      ).toBe(200);
      expect(
        await prisma.recordingAudioTrack.count({
          where: { recordingId, trackId: 'TR_gleb' },
        }),
      ).toBe(1);

      const unpublished = JSON.stringify({
        event: 'track_unpublished',
        id: 'EV_unpub_boris',
        createdAt: '1700000000',
        room: { name: call.conferenceId },
        participant: { identity: borisJoin.sessionId, kind: 'STANDARD' },
        track: { sid: 'TR_boris', source: 'MICROPHONE' },
      });
      expect(
        (await postWebhook(unpublished, await signWebhook(unpublished)))
          .statusCode,
      ).toBe(200);
      expect(
        await prisma.recordingAudioTrack.findFirst({
          where: { recordingId, trackId: 'TR_boris' },
        }),
      ).toMatchObject({ status: 'STOPPING' });

      vi.mocked(livekit.listParticipants).mockResolvedValue([
        microphone(borisJoin.sessionId, 'TR_boris_2'),
      ]);
      expect(
        (
          await publishTrack(
            call.conferenceId,
            borisJoin.sessionId,
            'TR_boris_2',
          )
        ).statusCode,
      ).toBe(200);

      const phone = await connect(anna);
      const phoneJoin = await joinConference(phone, call.room.slug);
      expect(phoneJoin.participantId).toBe(call.participantId);
      expect(phoneJoin.sessionId).not.toBe(call.sessionId);
      vi.mocked(livekit.listParticipants).mockResolvedValue([
        microphone(phoneJoin.sessionId, 'TR_phone'),
      ]);
      expect(
        (await publishTrack(call.conferenceId, phoneJoin.sessionId, 'TR_phone'))
          .statusCode,
      ).toBe(200);

      const annaTracks = await prisma.recordingAudioTrack.findMany({
        where: { recordingId, participantId: call.participantId },
      });
      expect(annaTracks.map((item) => item.sessionId).sort()).toEqual(
        [call.sessionId, phoneJoin.sessionId].sort(),
      );
      expect(
        await prisma.recordingAudioTrack.count({
          where: { recordingId, sessionId: borisJoin.sessionId },
        }),
      ).toBe(2);
    } finally {
      vi.mocked(livekit.listParticipants).mockResolvedValue([]);
    }
  });

  it('сохраняет метки Egress и не роняет MP4 из-за ошибки одной дорожки', async () => {
    const owner = await createUser('Автор');
    const other = await createUser('Второй');
    const call = await openCall(owner);
    const otherJoin = await joinConference(
      await connect(other),
      call.room.slug,
    );
    const livekit = app.get(LivekitService);
    vi.mocked(livekit.listParticipants).mockResolvedValue([
      microphone(otherJoin.sessionId, 'TR_bad'),
      microphone(call.sessionId, 'TR_ok'),
    ]);
    vi.mocked(egressApi.startAudioTrack).mockRejectedValueOnce(
      new Error('encoder failed'),
    );

    try {
      const created = await api('POST', '/recordings', {
        headers: owner.auth,
        payload: {
          roomId: call.room.id,
          title: 'С ошибкой дорожки',
          source: 'LIVEKIT_EGRESS',
        },
      });

      expect(created.statusCode, created.body).toBe(201);
      const body = created.json() as RecordingBody;
      expect(body.status).toBe('RECORDING');
      expect(
        await prisma.recordingAudioTrack.findMany({
          where: { recordingId: body.id },
          orderBy: { trackId: 'asc' },
        }),
      ).toEqual([
        expect.objectContaining({ trackId: 'TR_bad', status: 'FAILED' }),
        expect.objectContaining({ trackId: 'TR_ok', status: 'RECORDING' }),
      ]);

      const track = await prisma.recordingAudioTrack.findFirstOrThrow({
        where: { recordingId: body.id, trackId: 'TR_ok' },
      });
      const stopped = await api('POST', `/recordings/${body.id}/stop`, {
        headers: owner.auth,
      });
      expect(stopped.statusCode, stopped.body).toBe(200);
      expect(vi.mocked(egressApi.stop)).toHaveBeenCalledWith(track.egressId);
      expect(
        await prisma.roomRecording.findUnique({ where: { id: body.id } }),
      ).toMatchObject({
        status: expect.stringMatching(/STOPPING|PROCESSING/),
      });
      await mkdir(path.dirname(path.join(recordingsDir, track.storageKey)), {
        recursive: true,
      });
      await writeFile(path.join(recordingsDir, track.storageKey), ogg());
      const startedMs = Date.parse('2026-12-11T12:00:01.500Z');
      const ended = JSON.stringify({
        event: 'egress_ended',
        id: 'EV_audio_ok',
        createdAt: '1700000000',
        egressInfo: {
          egressId: track.egressId,
          roomName: call.conferenceId,
          status: 'EGRESS_COMPLETE',
          startedAt: String(startedMs * 1_000_000),
          endedAt: String((startedMs + 12_500) * 1_000_000),
          fileResults: [
            {
              filename: `/recordings/${track.storageKey}`,
              duration: '12500000000',
              size: '32',
            },
          ],
        },
      });
      expect(
        (await postWebhook(ended, await signWebhook(ended))).statusCode,
      ).toBe(200);

      const ready = await api('GET', `/recordings/${body.id}/audio-tracks`, {
        headers: owner.auth,
      });
      expect(ready.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            trackId: 'TR_ok',
            status: 'READY',
            duration: 12.5,
            startedAt: '2026-12-11T12:00:01.500Z',
            fileSize: '32',
          }),
        ]),
      );
      expect(
        await prisma.roomRecording.findUnique({ where: { id: body.id } }),
      ).not.toMatchObject({ status: RecordingStatus.FAILED });
    } finally {
      vi.mocked(livekit.listParticipants).mockResolvedValue([]);
    }
  });
});

describe('транскрипция аудиодорожек', () => {
  const workerSpies: Array<{ mockRestore: () => void }> = [];

  afterEach(() => {
    for (const spy of workerSpies.splice(0)) {
      spy.mockRestore();
    }
  });

  function oggHeader(): Buffer {
    const buffer = Buffer.alloc(32);
    buffer.write('OggS', 0, 'ascii');
    return buffer;
  }

  function jobFor(recordingId: string): TranscriptionProgress {
    const data = {
      recordingId,
      replace: true,
      prepared: false,
      doneTrackIds: [] as string[],
      failedTrackIds: [] as string[],
    };

    return {
      data,
      async updateData(next) {
        data.replace = next.replace;
        data.prepared = next.prepared;
        data.doneTrackIds = [...next.doneTrackIds];
        data.failedTrackIds = [...next.failedTrackIds];
      },
    };
  }

  function mockWorker(
    impl: (storageKey: string) => Promise<{
      segments: Array<{
        startTime: number;
        endTime: number;
        text: string;
        words: Array<{
          text: string;
          startTime: number;
          endTime: number;
        }> | null;
      }>;
      durationMs: number;
      processingMs: number;
      speech: boolean;
    }>,
  ) {
    const spy = vi
      .spyOn(app.get(TranscriptionWorkerClient), 'transcribe')
      .mockImplementation(impl);
    workerSpies.push(spy);
    return spy;
  }

  async function seedTrack(input: {
    recordingId: string;
    participantId: string;
    sessionId: string;
    trackId: string;
    startedAt: string;
    bytes?: Buffer;
  }) {
    const storageKey = `${input.recordingId}/audio/${input.sessionId}-${input.trackId}.ogg`;

    if (input.bytes) {
      const filePath = path.join(recordingsDir, storageKey);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, input.bytes);
    }

    return prisma.recordingAudioTrack.create({
      data: {
        recordingId: input.recordingId,
        participantId: input.participantId,
        sessionId: input.sessionId,
        trackId: input.trackId,
        storageKey,
        status: 'READY',
        startedAt: new Date(input.startedAt),
        fileSize: BigInt(input.bytes?.length ?? 0),
        duration: 4.5,
      },
    });
  }

  it('разбирает ответ worker и состояния очереди', () => {
    expect(
      parseWorkerTranscript({
        segments: [
          {
            startTime: 1200,
            endTime: 4500,
            text: ' Давайте  обсудим ',
            words: [{ text: 'Давайте', startTime: 1200, endTime: 1800 }],
          },
          { startTime: 10, endTime: 1, text: 'битый' },
        ],
        durationMs: 4500,
        processingMs: 20,
      }).segments,
    ).toEqual([
      {
        startTime: 1200,
        endTime: 4500,
        text: 'Давайте обсудим',
        words: [{ text: 'Давайте', startTime: 1200, endTime: 1800 }],
      },
    ]);
    expect(errorForStatus(429, 'занят').retryable).toBe(true);
    expect(errorForStatus(422, 'Не удалось декодировать аудио').retryable).toBe(
      false,
    );
    expect(errorForStatus(500, 'boom').retryable).toBe(true);
    expect(isActiveJobState('active')).toBe(true);
    expect(isActiveJobState('completed')).toBe(false);
    expect(isFinalAttempt(5, 5)).toBe(true);
    expect(isFinalAttempt(4, 5)).toBe(false);
  });

  it('завершает запись без готовых дорожек и не зовёт распознавание', async () => {
    const owner = await createUser('Ильназ');
    const room = await createRoom(owner);
    const recording = await createRecording(owner, room.id, {
      title: 'Пустая',
    });
    const spy = mockWorker(async () => {
      throw new Error('worker не должен вызываться');
    });

    expect(
      (await api('POST', `/recordings/${recording.id}/transcribe`)).statusCode,
    ).toBe(401);
    const started = await api(
      'POST',
      `/recordings/${recording.id}/transcribe`,
      {
        headers: owner.auth,
      },
    );

    expect(started.statusCode, started.body).toBe(202);
    expect(started.json()).toMatchObject({
      status: 'COMPLETED',
      errorMessage: null,
    });
    expect(spy).not.toHaveBeenCalled();

    const transcript = await api(
      'GET',
      `/recordings/${recording.id}/transcript`,
      {
        headers: owner.auth,
      },
    );
    expect(transcript.statusCode, transcript.body).toBe(200);
    expect(transcript.json()).toEqual({
      status: 'COMPLETED',
      duration: null,
      segments: [],
    });
    expect(
      (
        await api('GET', `/recordings/${randomUUID()}/transcription-status`, {
          headers: owner.auth,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('сохраняет реплики участников и не плодит дубли при повторе', async () => {
    const owner = await createUser('Ильназ');
    const guest = await createUser('Марат');
    const stranger = await createUser('Чужой');
    const call = await openCall(owner);
    const guestJoin = await joinConference(
      await connect(guest),
      call.room.slug,
    );
    const recording = await createRecording(owner, call.room.id, {
      title: 'Два микрофона',
    });
    const ilnaz = await seedTrack({
      recordingId: recording.id,
      participantId: call.participantId,
      sessionId: call.sessionId,
      trackId: 'TR_ilnaz',
      startedAt: '2026-12-12T10:00:00.000Z',
      bytes: oggHeader(),
    });
    const marat = await seedTrack({
      recordingId: recording.id,
      participantId: guestJoin.participantId,
      sessionId: guestJoin.sessionId,
      trackId: 'TR_marat',
      startedAt: '2026-12-12T10:00:02.000Z',
      bytes: oggHeader(),
    });
    const calls: string[] = [];
    mockWorker(async (storageKey) => {
      calls.push(storageKey);
      const own = storageKey.endsWith('-TR_ilnaz.ogg');

      return {
        segments: [
          {
            startTime: own ? 1200 : 300,
            endTime: own ? 4500 : 2100,
            text: own ? 'Давайте обсудим архитектуру' : 'Согласен',
            words: [
              {
                text: own ? 'Давайте' : 'Согласен',
                startTime: own ? 1200 : 300,
                endTime: own ? 1800 : 900,
              },
            ],
          },
        ],
        durationMs: 4500,
        processingMs: 25,
        speech: true,
      };
    });
    const service = app.get(RecordingTranscriptionService);
    const job = jobFor(recording.id);

    expect(
      (
        await api('GET', `/recordings/${recording.id}/transcript`, {
          headers: owner.auth,
        })
      ).statusCode,
    ).toBe(404);

    const started = await api(
      'POST',
      `/recordings/${recording.id}/transcribe`,
      {
        headers: owner.auth,
      },
    );
    expect(started.statusCode, started.body).toBe(202);
    expect(started.json()).toMatchObject({ status: 'PENDING' });
    expect(calls).toEqual([]);

    await prisma.roomRecording.update({
      where: { id: recording.id },
      data: {
        startedAt: new Date('2026-12-12T10:00:00.000Z'),
        duration: 30,
      },
    });
    await service.run(job);

    const transcript = await api(
      'GET',
      `/recordings/${recording.id}/transcript`,
      {
        headers: owner.auth,
      },
    );
    expect(transcript.statusCode, transcript.body).toBe(200);
    expect(transcript.json()).toMatchObject({
      status: 'COMPLETED',
      duration: 30_000,
      segments: [
        {
          participantId: call.participantId,
          participantName: 'Ильназ',
          startTime: 1200,
          endTime: 4500,
          text: 'Давайте обсудим архитектуру',
          words: [{ text: 'Давайте', startTime: 1200, endTime: 1800 }],
        },
        {
          participantId: guestJoin.participantId,
          participantName: 'Марат',
          startTime: 2300,
          endTime: 4100,
          text: 'Согласен',
          words: [{ text: 'Согласен', startTime: 2300, endTime: 2900 }],
        },
      ],
    });
    expect(transcript.json().segments).toHaveLength(2);
    expect(
      await prisma.recordingTranscriptSegment.findFirst({
        where: { audioTrackId: marat.id },
      }),
    ).toMatchObject({ startTime: 300, endTime: 2100, videoStartTime: 2300 });
    expect(calls).toEqual([ilnaz.storageKey, marat.storageKey]);
    expect(ilnaz.storageKey.includes('..')).toBe(false);
    expect(path.isAbsolute(calls[0])).toBe(false);

    await service.run(job);
    expect(calls).toEqual([ilnaz.storageKey, marat.storageKey]);
    expect(
      await prisma.recordingTranscriptSegment.count({
        where: { recordingId: recording.id },
      }),
    ).toBe(2);

    const restarted = await api(
      'POST',
      `/recordings/${recording.id}/transcribe`,
      { headers: owner.auth },
    );
    expect(restarted.statusCode, restarted.body).toBe(202);
    expect(restarted.json()).toMatchObject({ status: 'PENDING' });
    await service.run(jobFor(recording.id));
    expect(calls).toHaveLength(4);
    expect(
      await prisma.recordingTranscriptSegment.count({
        where: { recordingId: recording.id },
      }),
    ).toBe(2);

    const shared = await api('POST', `/recordings/${recording.id}/shares`, {
      headers: owner.auth,
      payload: { userId: guest.id },
    });
    expect(shared.statusCode, shared.body).toBe(201);
    expect(
      (
        await api('GET', `/recordings/${recording.id}/transcript`, {
          headers: guest.auth,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await api('POST', `/recordings/${recording.id}/transcribe`, {
          headers: guest.auth,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await api('GET', `/recordings/${recording.id}/transcription-status`, {
          headers: stranger.auth,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('считает файл без речи успешным пустым результатом', async () => {
    const owner = await createUser('Тишина');
    const call = await openCall(owner);
    const recording = await createRecording(owner, call.room.id, {
      title: 'Без речи',
    });
    await seedTrack({
      recordingId: recording.id,
      participantId: call.participantId,
      sessionId: call.sessionId,
      trackId: 'TR_quiet',
      startedAt: '2026-12-12T10:00:00.000Z',
      bytes: oggHeader(),
    });
    mockWorker(async () => ({
      segments: [],
      durationMs: 30000,
      processingMs: 8,
      speech: false,
    }));

    await api('POST', `/recordings/${recording.id}/transcribe`, {
      headers: owner.auth,
    });
    await app.get(RecordingTranscriptionService).run(jobFor(recording.id));

    const transcript = await api(
      'GET',
      `/recordings/${recording.id}/transcript`,
      {
        headers: owner.auth,
      },
    );
    expect(transcript.json()).toEqual({
      status: 'COMPLETED',
      duration: null,
      segments: [],
    });
  });

  it('повторяет временную ошибку и не распознаёт готовую дорожку заново', async () => {
    const owner = await createUser('Повтор');
    const other = await createUser('Второй');
    const call = await openCall(owner);
    const otherJoin = await joinConference(
      await connect(other),
      call.room.slug,
    );
    const recording = await createRecording(owner, call.room.id, {
      title: 'С обрывом',
    });
    const first = await seedTrack({
      recordingId: recording.id,
      participantId: call.participantId,
      sessionId: call.sessionId,
      trackId: 'TR_first',
      startedAt: '2026-12-12T10:00:00.000Z',
      bytes: oggHeader(),
    });
    const second = await seedTrack({
      recordingId: recording.id,
      participantId: otherJoin.participantId,
      sessionId: otherJoin.sessionId,
      trackId: 'TR_second',
      startedAt: '2026-12-12T10:00:01.000Z',
      bytes: oggHeader(),
    });
    const calls: string[] = [];
    mockWorker(async (storageKey) => {
      calls.push(storageKey);

      if (storageKey.endsWith('-TR_second.ogg')) {
        throw new TranscriptionWorkerError('worker down', true);
      }

      return {
        segments: [
          {
            startTime: 0,
            endTime: 1000,
            text: 'Первая реплика',
            words: null,
          },
        ],
        durationMs: 1000,
        processingMs: 5,
        speech: true,
      };
    });
    const service = app.get(RecordingTranscriptionService);
    await api('POST', `/recordings/${recording.id}/transcribe`, {
      headers: owner.auth,
    });
    const job = jobFor(recording.id);

    await expect(service.run(job)).rejects.toThrow('worker down');
    expect(calls).toEqual([first.storageKey, second.storageKey]);
    expect(
      await prisma.recordingTranscription.findUnique({
        where: { recordingId: recording.id },
      }),
    ).toMatchObject({ status: 'PROCESSING' });
    expect(
      await prisma.recordingTranscriptSegment.count({
        where: { recordingId: recording.id },
      }),
    ).toBe(1);

    await expect(service.run(job)).rejects.toThrow('worker down');
    expect(calls).toEqual([
      first.storageKey,
      second.storageKey,
      second.storageKey,
    ]);
    expect(
      await prisma.recordingTranscriptSegment.count({
        where: { recordingId: recording.id },
      }),
    ).toBe(1);
  });

  it('не читает отсутствующий или повреждённый файл через worker', async () => {
    const owner = await createUser('Битый');
    const call = await openCall(owner);
    const recording = await createRecording(owner, call.room.id, {
      title: 'Битый файл',
    });
    await seedTrack({
      recordingId: recording.id,
      participantId: call.participantId,
      sessionId: call.sessionId,
      trackId: 'TR_bad',
      startedAt: '2026-12-12T10:00:00.000Z',
      bytes: Buffer.from('XXXX'),
    });
    const spy = mockWorker(async () => {
      throw new Error('worker не должен вызываться');
    });
    const service = app.get(RecordingTranscriptionService);

    await api('POST', `/recordings/${recording.id}/transcribe`, {
      headers: owner.auth,
    });
    await service.run(jobFor(recording.id));

    expect(spy).not.toHaveBeenCalled();
    expect(
      await prisma.recordingTranscription.findUnique({
        where: { recordingId: recording.id },
      }),
    ).toMatchObject({ status: 'FAILED' });

    const missing = await createRecording(owner, call.room.id, {
      title: 'Файл ещё не лежит',
    });
    await seedTrack({
      recordingId: missing.id,
      participantId: call.participantId,
      sessionId: call.sessionId,
      trackId: 'TR_late',
      startedAt: '2026-12-12T10:00:00.000Z',
    });
    await api('POST', `/recordings/${missing.id}/transcribe`, {
      headers: owner.auth,
    });
    await expect(service.run(jobFor(missing.id))).rejects.toBeInstanceOf(
      TranscriptionWorkerError,
    );
    expect(
      await prisma.recordingTranscription.findUnique({
        where: { recordingId: missing.id },
      }),
    ).toMatchObject({ status: 'PROCESSING' });
  });

  it('отличает старт файла Egress от старта процесса', () => {
    const session = 1_700_000_000_000_000_000n;
    const file = 1_700_000_000_400_000_000n;
    const state = toEgressState({
      egressId: 'EG_sync',
      roomName: 'room',
      status: EgressStatus.EGRESS_COMPLETE,
      startedAt: session,
      endedAt: session + 5_000_000_000n,
      error: '',
      details: '',
      fileResults: [
        {
          filename: '/recordings/not-used.mp4',
          location: '',
          startedAt: file,
          endedAt: file + 4_500_000_000n,
          duration: 4_500_000_000n,
          size: 10n,
        },
      ],
    } as EgressInfo);

    expect(state.fileStartedAt).toBeInstanceOf(Date);
    expect(state.startedAt).toBeInstanceOf(Date);
    expect(state.fileStartedAt!.getTime() - state.startedAt!.getTime()).toBe(
      400,
    );
    expect(
      mediaFileStartedAt(
        state.startedAt,
        state.fileStartedAt ?? null,
      )?.getTime(),
    ).toBe(state.fileStartedAt!.getTime());
    expect(mediaFileStartedAt(state.startedAt, null)).toEqual(state.startedAt);
    expect(timelineOffsetMs(null, state.fileStartedAt ?? null)).toBeNull();
  });

  it('собирает реплики трёх участников на шкале MP4', async () => {
    const ilnaz = await createUser('Ильназ');
    const marat = await createUser('Марат');
    const vera = await createUser('Вера');
    const call = await openCall(ilnaz);
    const maratJoin = await joinConference(
      await connect(marat),
      call.room.slug,
    );
    const veraJoin = await joinConference(await connect(vera), call.room.slug);
    const phone = await connect(ilnaz);
    const phoneJoin = await joinConference(phone, call.room.slug);
    const again = await connect(ilnaz);
    const againJoin = await joinConference(again, call.room.slug);
    expect(phoneJoin.participantId).toBe(call.participantId);
    expect(againJoin.participantId).toBe(call.participantId);
    expect(phoneJoin.sessionId).not.toBe(call.sessionId);
    expect(againJoin.sessionId).not.toBe(phoneJoin.sessionId);

    const recording = await createRecording(ilnaz, call.room.id, {
      title: 'Три участника',
    });
    const videoStartedAt = new Date('2026-12-12T12:00:00.000Z');
    await prisma.roomRecording.update({
      where: { id: recording.id },
      data: { startedAt: videoStartedAt, duration: 60 },
    });

    const tracks = [
      {
        trackId: 'TR_open',
        participantId: call.participantId,
        sessionId: call.sessionId,
        startedAt: '2026-12-12T12:00:00.000Z',
        text: 'Начинаем',
        startTime: 2000,
        endTime: 3500,
        word: { text: 'Начинаем', startTime: 2100, endTime: 2400 },
      },
      {
        trackId: 'TR_phone',
        participantId: phoneJoin.participantId,
        sessionId: phoneJoin.sessionId,
        startedAt: '2026-12-12T12:00:08.000Z',
        text: 'Со второго устройства',
        startTime: 0,
        endTime: 400,
      },
      {
        trackId: 'TR_marat',
        participantId: maratJoin.participantId,
        sessionId: maratJoin.sessionId,
        startedAt: '2026-12-12T12:00:10.000Z',
        text: 'Я подключился позже',
        startTime: 400,
        endTime: 2000,
      },
      {
        trackId: 'TR_vera',
        participantId: veraJoin.participantId,
        sessionId: veraJoin.sessionId,
        startedAt: '2026-12-12T12:00:05.000Z',
        text: 'Говорю одновременно',
        startTime: 6000,
        endTime: 8000,
      },
      {
        trackId: 'TR_back',
        participantId: againJoin.participantId,
        sessionId: againJoin.sessionId,
        startedAt: '2026-12-12T12:00:20.000Z',
        text: 'Я переподключился',
        startTime: 100,
        endTime: 900,
      },
      {
        trackId: 'TR_none',
        participantId: call.participantId,
        sessionId: call.sessionId,
        startedAt: '2026-12-12T12:00:00.000Z',
        text: 'Без часов',
        startTime: 0,
        endTime: 500,
        clearClock: true,
      },
    ] as const;

    for (const track of tracks) {
      const row = await seedTrack({
        recordingId: recording.id,
        participantId: track.participantId,
        sessionId: track.sessionId,
        trackId: track.trackId,
        startedAt: track.startedAt,
        bytes: oggHeader(),
      });

      if ('clearClock' in track) {
        await prisma.recordingAudioTrack.update({
          where: { id: row.id },
          data: { startedAt: null },
        });
      }
    }

    mockWorker(async (storageKey) => {
      const track = tracks.find((item) =>
        storageKey.endsWith(`-${item.trackId}.ogg`),
      );

      if (!track) {
        throw new Error(`неизвестная дорожка ${storageKey}`);
      }

      return {
        segments: [
          {
            startTime: track.startTime,
            endTime: track.endTime,
            text: track.text,
            words: 'word' in track ? [track.word] : null,
          },
        ],
        durationMs: track.endTime,
        processingMs: 5,
        speech: true,
      };
    });

    await api('POST', `/recordings/${recording.id}/transcribe`, {
      headers: ilnaz.auth,
    });
    await app.get(RecordingTranscriptionService).run(jobFor(recording.id));

    const load = () =>
      api('GET', `/recordings/${recording.id}/transcript`, {
        headers: ilnaz.auth,
      });
    const first = await load();
    const second = await load();

    expect(first.statusCode, first.body).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(first.json()).toMatchObject({
      status: 'COMPLETED',
      duration: 60_000,
      segments: [
        {
          participantId: call.participantId,
          participantName: 'Ильназ',
          startTime: 2000,
          endTime: 3500,
          text: 'Начинаем',
          words: [{ text: 'Начинаем', startTime: 2100, endTime: 2400 }],
        },
        {
          participantId: call.participantId,
          participantName: 'Ильназ',
          startTime: 8000,
          endTime: 8400,
          text: 'Со второго устройства',
          words: null,
        },
        {
          participantId: maratJoin.participantId,
          participantName: 'Марат',
          startTime: 10400,
          endTime: 12000,
          text: 'Я подключился позже',
          words: null,
        },
        {
          participantId: veraJoin.participantId,
          participantName: 'Вера',
          startTime: 11000,
          endTime: 13000,
          text: 'Говорю одновременно',
          words: null,
        },
        {
          participantId: call.participantId,
          participantName: 'Ильназ',
          startTime: 20100,
          endTime: 20900,
          text: 'Я переподключился',
          words: null,
        },
      ],
    });
    expect(first.json().segments).toHaveLength(5);
    expect(
      await prisma.recordingTranscriptSegment.count({
        where: { recordingId: recording.id },
      }),
    ).toBe(6);
    expect(
      await prisma.recordingTranscriptSegment.findFirst({
        where: { recordingId: recording.id, text: 'Я подключился позже' },
      }),
    ).toMatchObject({
      startTime: 400,
      endTime: 2000,
      videoStartTime: 10400,
      videoEndTime: 12000,
    });
    expect(
      await prisma.recordingTranscriptSegment.findFirst({
        where: { recordingId: recording.id, text: 'Без часов' },
      }),
    ).toMatchObject({
      startTime: 0,
      endTime: 500,
      videoStartTime: null,
      videoEndTime: null,
    });
    expect(
      await prisma.recordingTranscriptSegment.findFirst({
        where: { recordingId: recording.id, text: 'Начинаем' },
      }),
    ).toMatchObject({
      startTime: 2000,
      words: [
        {
          text: 'Начинаем',
          startTime: 2100,
          endTime: 2400,
          videoStartTime: 2100,
          videoEndTime: 2400,
        },
      ],
    });
  });
});

describe('качество общего MP4', () => {
  function egressInfo(roomName: string): EgressInfo {
    return {
      egressId: 'EG_quality',
      roomName,
      status: EgressStatus.EGRESS_STARTING,
    } as EgressInfo;
  }

  it('кодирует Room Composite в 1920×1080 и 30 FPS и не ставит этот пресет на OGG', async () => {
    expect(parseRecordingQuality(undefined)).toBe('1080p');
    expect(parseRecordingQuality(' 1080p ')).toBe('1080p');
    expect(parseRecordingQuality('720p')).toBe('720p');
    expect(() => parseRecordingQuality('4k')).toThrow(/720p или 1080p/);
    expect(compositeRecordingProfile('1080p')).toEqual({
      preset: EncodingOptionsPreset.H264_1080P_30,
      width: 1920,
      height: 1080,
      fps: 30,
    });
    expect(compositeRecordingProfile('720p')).toEqual({
      preset: EncodingOptionsPreset.H264_720P_30,
      width: 1280,
      height: 720,
      fps: 30,
    });

    const saved = vi
      .mocked(egressApi.startRoomComposite)
      .getMockImplementation();
    vi.mocked(egressApi.startRoomComposite).mockRestore();
    const client = Reflect.get(egressApi, 'client') as {
      startEgress: (request: {
        encoding: { case?: string; value?: number };
        outputs?: Array<{
          config?: {
            case?: string;
            value?: { filepath?: string };
          };
        }>;
      }) => Promise<EgressInfo>;
      startRoomCompositeEgress: (
        roomName: string,
        output: unknown,
        options: { encodingOptions?: number },
      ) => Promise<EgressInfo>;
      startTrackEgress: (
        roomName: string,
        output: { filepath?: string },
        trackId: string,
      ) => Promise<EgressInfo>;
    };
    const startEgress = vi.spyOn(client, 'startEgress');
    const legacy = vi.spyOn(client, 'startRoomCompositeEgress');
    const track = vi.spyOn(client, 'startTrackEgress');

    try {
      const roomName = randomUUID();
      const recordingId = randomUUID();
      startEgress.mockResolvedValue(egressInfo(roomName));
      await egressApi.startRoomComposite(roomName, recordingId);

      expect(startEgress).toHaveBeenCalledTimes(1);
      expect(startEgress.mock.calls[0][0].encoding).toEqual({
        case: 'preset',
        value: EncodingOptionsPreset.H264_1080P_30,
      });
      expect(legacy).not.toHaveBeenCalled();

      startEgress.mockRejectedValue(
        new ServerError(
          'unimplemented',
          'нет StartEgress',
          501,
          'unimplemented',
        ),
      );
      legacy.mockResolvedValue(egressInfo(roomName));
      await egressApi.startRoomComposite(randomUUID(), randomUUID());
      expect(legacy.mock.calls[0][2]).toMatchObject({
        encodingOptions: EncodingOptionsPreset.H264_1080P_30,
        layout: 'grid',
      });

      const savedAudio = vi
        .mocked(egressApi.startAudioTrack)
        .getMockImplementation();
      vi.mocked(egressApi.startAudioTrack).mockRestore();
      startEgress.mockClear();
      track.mockClear();
      startEgress.mockResolvedValue(egressInfo(roomName));

      try {
        await egressApi.startAudioTrack(
          roomName,
          recordingId,
          randomUUID(),
          'TR_mic',
        );
      } finally {
        vi.spyOn(egressApi, 'startAudioTrack').mockImplementation(
          savedAudio ??
            (async () => {
              throw new Error('потерян mock startAudioTrack');
            }),
        );
      }

      const videoPresets = [
        EncodingOptionsPreset.H264_1080P_30,
        EncodingOptionsPreset.H264_720P_30,
      ];
      const audioPaths = [
        ...startEgress.mock.calls.map((call) => {
          expect(videoPresets).not.toContain(call[0].encoding.value);
          const output = call[0].outputs[0]?.config;

          return output?.case === 'file' ? (output.value.filepath ?? '') : '';
        }),
        ...track.mock.calls.map((call) => String(call[1].filepath ?? '')),
      ];

      expect(audioPaths.some((item) => item.endsWith('.ogg'))).toBe(true);
    } finally {
      startEgress.mockRestore();
      legacy.mockRestore();
      track.mockRestore();
      vi.spyOn(egressApi, 'startRoomComposite').mockImplementation(
        saved ??
          (async () => {
            throw new Error('потерян mock startRoomComposite');
          }),
      );
    }
  });
});
