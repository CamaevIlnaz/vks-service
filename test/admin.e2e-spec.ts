import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { UserRole, UserStatus } from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const EMAIL_DOMAIN = 'e2e-admin.vks.test';
const PASSWORD = 'correct-horse-battery';

let app: NestFastifyApplication;
let prisma: PrismaService;
let prefix: string;
let ipCounter = 0;

interface TestUser {
  id: number;
  email: string;
  name: string;
  accessToken: string;
  auth: { authorization: string };
}

function nextIp(): string {
  ipCounter += 1;
  return `10.7.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

function api(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  options: { headers?: Record<string, string>; payload?: object } = {},
) {
  return app.inject({
    method,
    url: `/${prefix}${url}`,
    remoteAddress: nextIp(),
    headers: options.headers,
    payload: options.payload,
  });
}

async function createUser(name = 'Тест'): Promise<TestUser> {
  const email = `user-${randomUUID()}@${EMAIL_DOMAIN}`;
  const body = (
    await api('POST', '/auth/register', {
      payload: { email, password: PASSWORD, name },
    })
  ).json();

  return {
    id: body.user.id,
    email,
    name,
    accessToken: body.accessToken,
    auth: { authorization: `Bearer ${body.accessToken}` },
  };
}

async function promote(user: TestUser): Promise<TestUser> {
  await prisma.user.update({
    where: { id: user.id },
    data: { role: UserRole.ADMIN },
  });

  return user;
}

async function createAdmin(name = 'Админ'): Promise<TestUser> {
  return promote(await createUser(name));
}

async function createRoom(owner: TestUser, payload: object = {}) {
  const response = await api('POST', '/rooms', {
    headers: owner.auth,
    payload: { name: 'Комната', ...payload },
  });

  expect(response.statusCode).toBe(201);

  return response.json();
}

async function withExclusiveAdmins<T>(
  adminIds: number[],
  run: () => Promise<T>,
): Promise<T> {
  const previous = await prisma.user.findMany({
    where: { role: UserRole.ADMIN, id: { notIn: adminIds } },
    select: { id: true },
  });

  if (previous.length > 0) {
    await prisma.user.updateMany({
      where: { id: { in: previous.map((user) => user.id) } },
      data: { role: UserRole.USER },
    });
  }

  try {
    return await run();
  } finally {
    if (previous.length > 0) {
      await prisma.user.updateMany({
        where: { id: { in: previous.map((user) => user.id) } },
        data: { role: UserRole.ADMIN },
      });
    }
  }
}

beforeAll(async () => {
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
  prefix = process.env.API_PREFIX!.replace(/^\/+|\/+$/g, '');
});

afterAll(async () => {
  await app?.close();

  if (prisma) {
    const roomFilter = {
      owner: { email: { endsWith: `@${EMAIL_DOMAIN}` } },
    };

    await prisma.roomDocument.deleteMany({
      where: { room: roomFilter },
    });
    await prisma.roomMember.deleteMany({
      where: {
        OR: [
          { room: roomFilter },
          { user: { email: { endsWith: `@${EMAIL_DOMAIN}` } } },
        ],
      },
    });
    await prisma.room.deleteMany({ where: roomFilter });
    await prisma.user.deleteMany({
      where: { email: { endsWith: `@${EMAIL_DOMAIN}` } },
    });
  }
});

describe('доступ к /admin', () => {
  it('без авторизации отвечает 401, без роли ADMIN — 403', async () => {
    const user = await createUser('Обычный');
    const admin = await createAdmin();

    const anonymous = await api('GET', '/admin/users');
    const forbidden = await api('GET', '/admin/users', { headers: user.auth });
    const allowed = await api('GET', '/admin/users', { headers: admin.auth });

    expect(anonymous.statusCode).toBe(401);
    expect(forbidden.statusCode).toBe(403);
    expect(allowed.statusCode).toBe(200);
  });

  it('после назначения роли существующий токен получает доступ, после снятия — 403', async () => {
    const actor = await createAdmin('Назначающий');
    const user = await createUser('Кандидат');

    const before = await api('GET', '/admin/users', { headers: user.auth });
    expect(before.statusCode).toBe(403);

    const promoted = await api('PATCH', `/admin/users/${user.id}/role`, {
      headers: actor.auth,
      payload: { role: 'ADMIN' },
    });
    expect(promoted.statusCode).toBe(200);

    const afterPromote = await api('GET', '/admin/users', {
      headers: user.auth,
    });
    expect(afterPromote.statusCode).toBe(200);

    const demoted = await api('PATCH', `/admin/users/${user.id}/role`, {
      headers: actor.auth,
      payload: { role: 'USER' },
    });
    expect(demoted.statusCode).toBe(200);

    const afterDemote = await api('GET', '/admin/users', {
      headers: user.auth,
    });
    expect(afterDemote.statusCode).toBe(403);
  });
});

describe('GET /admin/users', () => {
  it('фильтрует по поиску, роли и статусу и возвращает счётчики без секретов', async () => {
    const admin = await createAdmin('Админ Списка');
    const marker = randomUUID().slice(0, 8);
    const owner = await createUser(`Владелец ${marker}`);
    const blocked = await createUser(`Блок ${marker}`);
    const other = await createUser(`Другой ${randomUUID().slice(0, 8)}`);

    await prisma.user.update({
      where: { id: blocked.id },
      data: { status: UserStatus.BLOCKED },
    });

    const room = await createRoom(owner, { name: `Комната ${marker}` });
    const document = await api('POST', `/rooms/${room.id}/documents`, {
      headers: owner.auth,
      payload: { title: `Документ ${marker}` },
    });
    expect(document.statusCode).toBe(201);

    const search = await api(
      'GET',
      `/admin/users?search=${encodeURIComponent(marker)}&limit=10`,
      { headers: admin.auth },
    );
    expect(search.statusCode).toBe(200);
    const searchBody = search.json();
    expect(searchBody).toMatchObject({
      page: 1,
      limit: 10,
    });
    expect(searchBody.total).toBe(2);
    expect(
      searchBody.items.map((item: { id: number }) => item.id).sort(),
    ).toEqual([owner.id, blocked.id].sort());

    const ownerItem = searchBody.items.find(
      (item: { id: number }) => item.id === owner.id,
    );
    expect(ownerItem).toMatchObject({
      id: owner.id,
      email: owner.email,
      name: owner.name,
      role: 'USER',
      status: 'ACTIVE',
      roomCount: 1,
      documentCount: 1,
    });
    expect(ownerItem).not.toHaveProperty('passwordHash');
    expect(ownerItem).not.toHaveProperty('password');
    expect(ownerItem).not.toHaveProperty('lastSeenAt');

    const byRole = await api(
      'GET',
      `/admin/users?role=ADMIN&search=${encodeURIComponent(admin.email)}`,
      { headers: admin.auth },
    );
    expect(byRole.statusCode).toBe(200);
    expect(byRole.json().items).toHaveLength(1);
    expect(byRole.json().items[0]).toMatchObject({
      id: admin.id,
      role: 'ADMIN',
    });

    const byStatus = await api(
      'GET',
      `/admin/users?status=BLOCKED&search=${encodeURIComponent(marker)}`,
      { headers: admin.auth },
    );
    expect(byStatus.statusCode).toBe(200);
    expect(byStatus.json().items).toHaveLength(1);
    expect(byStatus.json().items[0].id).toBe(blocked.id);

    const page = await api(
      'GET',
      `/admin/users?search=${encodeURIComponent(marker)}&page=2&limit=1`,
      { headers: admin.auth },
    );
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({ total: 2, page: 2, limit: 1 });
    expect(page.json().items).toHaveLength(1);

    const invalid = await api('GET', '/admin/users?role=SUPERADMIN', {
      headers: admin.auth,
    });
    expect(invalid.statusCode).toBe(400);

    const untouched = await api('GET', `/users/me`, { headers: other.auth });
    expect(untouched.statusCode).toBe(200);
    expect(untouched.json()).not.toHaveProperty('roomCount');
  });
});

describe('PATCH /admin/users/:id/role', () => {
  it('назначает и снимает роль, отклоняет свою роль и недопустимые значения', async () => {
    const admin = await createAdmin('Редактор Ролей');
    const user = await createUser('Пользователь Роли');

    const own = await api('PATCH', `/admin/users/${admin.id}/role`, {
      headers: admin.auth,
      payload: { role: 'USER' },
    });
    expect(own.statusCode).toBe(403);

    const invalid = await api('PATCH', `/admin/users/${user.id}/role`, {
      headers: admin.auth,
      payload: { role: 'SUPERADMIN' },
    });
    expect(invalid.statusCode).toBe(400);

    const missing = await api('PATCH', '/admin/users/999999999/role', {
      headers: admin.auth,
      payload: { role: 'ADMIN' },
    });
    expect(missing.statusCode).toBe(404);

    const promoted = await api('PATCH', `/admin/users/${user.id}/role`, {
      headers: admin.auth,
      payload: { role: 'ADMIN' },
    });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json()).toMatchObject({
      id: user.id,
      role: 'ADMIN',
    });
    expect(promoted.json()).not.toHaveProperty('passwordHash');

    const demoted = await api('PATCH', `/admin/users/${user.id}/role`, {
      headers: admin.auth,
      payload: { role: 'USER' },
    });
    expect(demoted.statusCode).toBe(200);
    expect(demoted.json().role).toBe('USER');
  });

  it('не снимает права с последнего администратора при конкурентных запросах', async () => {
    const first = await createAdmin('Первый');
    const second = await createAdmin('Второй');

    await withExclusiveAdmins([first.id, second.id], async () => {
      const [left, right] = await Promise.all([
        api('PATCH', `/admin/users/${second.id}/role`, {
          headers: first.auth,
          payload: { role: 'USER' },
        }),
        api('PATCH', `/admin/users/${first.id}/role`, {
          headers: second.auth,
          payload: { role: 'USER' },
        }),
      ]);

      const statuses = [left.statusCode, right.statusCode];
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      expect(
        statuses.filter((status) => status === 403 || status === 409),
      ).toHaveLength(1);

      const remaining = await prisma.user.findMany({
        where: { role: UserRole.ADMIN },
        select: { id: true },
      });
      expect(remaining).toHaveLength(1);
      expect([first.id, second.id]).toContain(remaining[0].id);
    });
  });
});

describe('GET /admin/users/:id/rooms', () => {
  it('возвращает свои комнаты и комнаты участия со связью, владельцем и счётчиками', async () => {
    const admin = await createAdmin('Админ Комнат');
    const owner = await createUser('Владелец Комнаты');
    const member = await createUser('Участник Комнаты');
    const stranger = await createUser('Чужой');

    const owned = await createRoom(owner, {
      name: 'Своя комната',
      accessType: 'CLOSED',
    });
    const foreign = await createRoom(stranger, { name: 'Чужая комната' });
    const added = await api('POST', `/rooms/${foreign.id}/members`, {
      headers: stranger.auth,
      payload: { userId: member.id },
    });
    expect(added.statusCode).toBe(201);

    const document = await api('POST', `/rooms/${owned.id}/documents`, {
      headers: owner.auth,
      payload: { title: 'Повестка' },
    });
    expect(document.statusCode).toBe(201);

    const ownerRooms = await api('GET', `/admin/users/${owner.id}/rooms`, {
      headers: admin.auth,
    });
    expect(ownerRooms.statusCode).toBe(200);
    expect(ownerRooms.json()).toMatchObject({ total: 1, page: 1, limit: 20 });
    expect(ownerRooms.json().items[0]).toMatchObject({
      id: owned.id,
      title: 'Своя комната',
      access: 'CLOSED',
      owner: { id: owner.id, name: owner.name },
      memberCount: 1,
      documentCount: 1,
      relation: 'OWNER',
    });

    const memberRooms = await api(
      'GET',
      `/admin/users/${member.id}/rooms?page=1&limit=10`,
      { headers: admin.auth },
    );
    expect(memberRooms.statusCode).toBe(200);
    expect(memberRooms.json().items).toHaveLength(1);
    expect(memberRooms.json().items[0]).toMatchObject({
      id: foreign.id,
      title: 'Чужая комната',
      access: 'OPEN',
      owner: { id: stranger.id, name: stranger.name },
      memberCount: 2,
      documentCount: 0,
      relation: 'MEMBER',
    });

    const missing = await api('GET', '/admin/users/999999999/rooms', {
      headers: admin.auth,
    });
    expect(missing.statusCode).toBe(404);

    const forbidden = await api('GET', `/admin/users/${owner.id}/rooms`, {
      headers: owner.auth,
    });
    expect(forbidden.statusCode).toBe(403);
  });
});
