import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import {
  RecordingStatus,
  RoomStatus,
  RoomType,
  UserStatus,
} from '../src/generated/prisma/client.js';
import { RecordingsService } from '../src/modules/recordings/recordings.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const EMAIL_DOMAIN = 'e2e-recordings.vks.test';
const PASSWORD = 'correct-horse-battery';

let app: NestFastifyApplication;
let prisma: PrismaService;
let recordings: RecordingsService;
let prefix: string;
let recordingsDir: string;
let previousDir: string | undefined;
let previousMax: string | undefined;
let ipCounter = 0;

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
  previousMax = process.env.RECORDING_MAX_BYTES;
  recordingsDir = path.join(os.tmpdir(), `vks-recordings-${randomUUID()}`);
  process.env.RECORDINGS_DIR = recordingsDir;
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

  prisma = app.get(PrismaService);
  recordings = app.get(RecordingsService);
  prefix = process.env.API_PREFIX!.replace(/^\/+|\/+$/g, '');
});

afterAll(async () => {
  try {
    if (prisma) {
      await prisma.roomRecording.deleteMany({
        where: {
          OR: [
            { createdBy: { email: { endsWith: `@${EMAIL_DOMAIN}` } } },
            { room: { owner: { email: { endsWith: `@${EMAIL_DOMAIN}` } } } },
          ],
        },
      });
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
