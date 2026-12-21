import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { MailService } from '../src/modules/mail/mail.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const EMAIL_DOMAIN = 'mcp.e2e.vks.test';
const PASSWORD = 'correct-horse-battery';
const REDIRECT = 'http://127.0.0.1/callback';
const ALL_SCOPES = [
  'meetings:read',
  'meetings:write',
  'rooms:read',
  'rooms:write',
  'documents:read',
  'documents:write',
  'recordings:read',
  'recordings:write',
  'transcriptions:read',
  'transcriptions:write',
].join(' ');

let app: NestFastifyApplication;
let prisma: PrismaService;
let prefix: string;
let resource: string;
let mcpUrl: string;
let ipCounter = 0;

function nextIp(): string {
  ipCounter += 1;
  return `10.20.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

function uniqueEmail(): string {
  return `user-${randomUUID()}@${EMAIL_DOMAIN}`;
}

function cookieValue(
  response: Awaited<ReturnType<NestFastifyApplication['inject']>>,
  name: string,
): string {
  const value = response.cookies.find((cookie) => cookie.name === name)?.value;

  if (!value) {
    throw new Error(`Нет cookie ${name}`);
  }

  return value;
}

function toolText(result: {
  content?: Array<{ type?: string; text?: string }>;
}): string {
  return result.content?.find((item) => item.type === 'text')?.text ?? '';
}

async function registerUser(name = 'MCP'): Promise<string> {
  const email = uniqueEmail();
  const response = await app.inject({
    method: 'POST',
    url: `/${prefix}/auth/register`,
    remoteAddress: nextIp(),
    payload: { email, password: PASSWORD, name },
  });

  expect(response.statusCode).toBe(201);

  return email;
}

async function loginSite(email: string): Promise<string> {
  const login = await app.inject({
    method: 'POST',
    url: `/${prefix}/auth/login`,
    remoteAddress: nextIp(),
    payload: { email, password: PASSWORD },
  });

  expect(login.statusCode).toBe(200);

  return login.json().accessToken as string;
}

async function openBrowserSession(accessToken: string): Promise<string> {
  const session = await app.inject({
    method: 'POST',
    url: `/${prefix}/ai-assistants/browser-session`,
    headers: {
      authorization: `Bearer ${accessToken}`,
      origin: process.env.APP_URL!,
    },
  });

  expect(session.statusCode).toBe(204);

  return cookieValue(session, 'mcp_browser');
}

async function issueToken(email: string, scope: string) {
  const registered = await app.inject({
    method: 'POST',
    url: '/oauth/register',
    payload: {
      client_name: 'E2E',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  });

  expect(registered.statusCode).toBe(201);
  const clientId = registered.json().client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope,
    state: 'e2e-state',
    resource,
  });
  const authorize = await app.inject({
    method: 'GET',
    url: `/oauth/authorize?${query.toString()}`,
  });

  expect(authorize.statusCode).toBe(302);
  const loginLocation = new URL(
    authorize.headers.location as string,
    'http://127.0.0.1',
  );

  expect(loginLocation.pathname).toBe('/login');
  const requestId = loginLocation.searchParams.get('requestId');

  expect(requestId).toBeTruthy();
  expect(authorize.headers.location).not.toContain('code_challenge');
  expect(authorize.body).not.toContain('<form');

  const accessToken = await loginSite(email);
  const browser = await openBrowserSession(accessToken);
  const consent = await app.inject({
    method: 'GET',
    url: `/oauth/authorize?${query.toString()}`,
    cookies: { mcp_browser: browser },
  });

  expect(consent.statusCode).toBe(302);
  expect(consent.headers.location).toMatch(/^\/oauth\/consent\?requestId=/);

  const described = await app.inject({
    method: 'GET',
    url: `/${prefix}/ai-assistants/oauth-requests/${requestId}`,
    headers: { authorization: `Bearer ${accessToken}` },
  });

  expect(described.statusCode).toBe(200);
  expect(described.json()).toMatchObject({
    requestId,
    clientId,
    clientName: 'E2E',
  });

  const approved = await app.inject({
    method: 'POST',
    url: `/${prefix}/ai-assistants/oauth-requests/${requestId}/approve`,
    headers: {
      authorization: `Bearer ${accessToken}`,
      origin: process.env.APP_URL!,
    },
  });

  expect(approved.statusCode).toBe(200);
  const redirectTo = approved.json().redirectTo as string;
  const code = new URL(redirectTo).searchParams.get('code');

  expect(code).toBeTruthy();
  expect(new URL(redirectTo).searchParams.get('state')).toBe('e2e-state');
  expect(redirectTo).not.toContain(accessToken);

  const replay = await app.inject({
    method: 'POST',
    url: `/${prefix}/ai-assistants/oauth-requests/${requestId}/approve`,
    headers: {
      authorization: `Bearer ${accessToken}`,
      origin: process.env.APP_URL!,
    },
  });

  expect(replay.statusCode).toBeGreaterThanOrEqual(400);

  const token = await app.inject({
    method: 'POST',
    url: '/oauth/token',
    payload: {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource,
    },
  });

  expect(token.statusCode).toBe(200);

  return {
    accessToken: token.json().access_token as string,
    refreshToken: token.json().refresh_token as string,
    siteAccessToken: accessToken,
    browser,
    clientId,
  };
}

async function connect(accessToken: string): Promise<Client> {
  const client = new Client({ name: 'vks-mcp-e2e', version: '1.0.0' });

  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );

  return client;
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(MailService)
    .useValue({ sendPasswordReset: async () => undefined })
    .compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
    { rawBody: true },
  );
  await setupApp(app);
  await app.init();
  await app.listen(0, '127.0.0.1');
  prisma = app.get(PrismaService);
  prefix = process.env.API_PREFIX!.replace(/^\/+|\/+$/g, '');
  resource = app.get(ConfigService).getOrThrow<string>('mcp.resource');
  mcpUrl = new URL('/mcp', await app.getUrl()).toString();
});

afterAll(async () => {
  const users = await prisma.user.findMany({
    where: { email: { endsWith: `@${EMAIL_DOMAIN}` } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);

  if (ids.length > 0) {
    await prisma.roomDocument.deleteMany({
      where: { room: { ownerId: { in: ids } } },
    });
    await prisma.meeting.deleteMany({ where: { organizerId: { in: ids } } });
    await prisma.room.deleteMany({ where: { ownerId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }

  await prisma.mcpOAuthClient.deleteMany({ where: { name: 'E2E' } });
  await app.close();
});

describe('MCP OAuth и Streamable HTTP', () => {
  it('не пускает анонимный вызов и публикует метаданные', async () => {
    const denied = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

    expect(denied.statusCode).toBe(401);
    expect(denied.headers['www-authenticate']).toContain('resource_metadata=');

    const prefixed = await app.inject({
      method: 'POST',
      url: `/${prefix}/mcp`,
    });

    expect(prefixed.statusCode).toBe(404);

    const resourceMetadata = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource',
    });
    const authorization = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server',
    });

    expect(resourceMetadata.statusCode).toBe(200);
    expect(resourceMetadata.json()).toMatchObject({
      resource,
      authorization_servers: [new URL(resource).origin],
      scopes_supported: expect.arrayContaining([
        'meetings:read',
        'rooms:write',
      ]),
    });
    expect(authorization.json()).toMatchObject({
      issuer: new URL(resource).origin,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });

    const loginPage = await app.inject({ method: 'GET', url: '/oauth/login' });
    const clientsPage = await app.inject({
      method: 'GET',
      url: '/oauth/clients',
    });

    expect(loginPage.statusCode).toBe(404);
    expect(clientsPage.statusCode).toBe(404);
  });

  it('выдаёт персональный токен и выполняет CRUD через официальный клиент', async () => {
    const email = await registerUser('Владелец MCP');
    const session = await issueToken(email, ALL_SCOPES);
    const client = await connect(session.accessToken);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);

      expect(names).toEqual(
        expect.arrayContaining([
          'list_meetings',
          'create_meeting',
          'delete_meeting',
          'list_rooms',
          'create_room',
          'update_room',
          'delete_room',
          'list_documents',
          'create_document',
          'update_document',
          'get_document',
          'delete_document',
          'list_recordings',
          'get_recording_link',
          'start_transcription',
          'search_transcriptions',
          'update_transcript_segment',
        ]),
      );

      const createdRoom = JSON.parse(
        toolText(
          await client.callTool({
            name: 'create_room',
            arguments: { name: 'Комната MCP', accessType: 'OPEN' },
          }),
        ),
      ) as { id: string; name: string };
      const rooms = JSON.parse(
        toolText(await client.callTool({ name: 'list_rooms', arguments: {} })),
      ) as { items: { id: string }[] };

      expect(rooms.items.map((room) => room.id)).toContain(createdRoom.id);

      const renamed = JSON.parse(
        toolText(
          await client.callTool({
            name: 'update_room',
            arguments: { roomId: createdRoom.id, name: 'Комната после правки' },
          }),
        ),
      ) as { name: string };

      expect(renamed.name).toBe('Комната после правки');

      const document = JSON.parse(
        toolText(
          await client.callTool({
            name: 'create_document',
            arguments: {
              roomId: createdRoom.id,
              title: 'Протокол',
              content: 'Первая версия',
            },
          }),
        ),
      ) as { id: string; content: string };

      expect(document.content).toBe('Первая версия');

      const edited = JSON.parse(
        toolText(
          await client.callTool({
            name: 'update_document',
            arguments: {
              roomId: createdRoom.id,
              documentId: document.id,
              title: 'Протокол встречи',
              content: 'Исправленный текст',
            },
          }),
        ),
      ) as { title: string; content: string };
      const stored = await prisma.roomDocument.findUniqueOrThrow({
        where: { id: document.id },
      });
      const yDoc = new Y.Doc();

      Y.applyUpdate(yDoc, new Uint8Array(stored.yjsState));

      expect(edited).toMatchObject({
        title: 'Протокол встречи',
        content: 'Исправленный текст',
      });
      expect(yDoc.getText('content').toString()).toBe('Исправленный текст');
      yDoc.destroy();

      const meeting = JSON.parse(
        toolText(
          await client.callTool({
            name: 'create_meeting',
            arguments: {
              roomId: createdRoom.id,
              title: 'Планёрка MCP',
              startsAt: '2027-03-01T10:00:00Z',
              endsAt: '2027-03-01T11:00:00Z',
              attendeeIds: [],
            },
          }),
        ),
      ) as { id: string; title: string };

      expect(meeting.title).toBe('Планёрка MCP');

      const pending = JSON.parse(
        toolText(
          await client.callTool({
            name: 'delete_room',
            arguments: { roomId: createdRoom.id },
          }),
        ),
      ) as { status: string; confirmationId: string; confirmUrl: string };

      expect(pending.status).toBe('confirmation_required');
      expect(pending.confirmUrl).toContain(pending.confirmationId);

      const forged = await client.callTool({
        name: 'delete_room',
        arguments: {
          roomId: createdRoom.id,
          confirmationId: randomUUID(),
        },
      });

      expect(forged.isError).toBe(true);
      expect(toolText(forged)).toContain('не одобрено');

      const approved = await app.inject({
        method: 'POST',
        url: `/oauth/confirm/${pending.confirmationId}`,
        cookies: { mcp_browser: session.browser },
        payload: { decision: 'approve' },
      });

      expect(approved.statusCode).toBe(200);

      const removed = JSON.parse(
        toolText(
          await client.callTool({
            name: 'delete_room',
            arguments: {
              roomId: createdRoom.id,
              confirmationId: pending.confirmationId,
            },
          }),
        ),
      ) as { status: string };

      expect(removed.status).toBe('deleted');

      const invalid = await client.callTool({
        name: 'create_room',
        arguments: { name: '' },
      });

      expect(invalid.isError).toBe(true);
      expect(toolText(invalid)).toContain('Input validation error');

      const missingLink = await client.callTool({
        name: 'get_recording_link',
        arguments: { recordingId: randomUUID() },
      });

      expect(missingLink.isError).toBe(true);
      expect(toolText(missingLink).length).toBeLessThan(500);

      const search = JSON.parse(
        toolText(
          await client.callTool({
            name: 'search_transcriptions',
            arguments: { text: 'протокол' },
          }),
        ),
      ) as { items: unknown[] };

      expect(search.items).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('не открывает чужую комнату и не пишет без scope', async () => {
    const ownerEmail = await registerUser('Владелец');
    const otherEmail = await registerUser('Другой');
    const owner = await issueToken(ownerEmail, ALL_SCOPES);
    const other = await issueToken(otherEmail, ALL_SCOPES);
    const reader = await issueToken(ownerEmail, 'rooms:read');
    const ownerClient = await connect(owner.accessToken);
    const otherClient = await connect(other.accessToken);
    const readerClient = await connect(reader.accessToken);

    try {
      const room = JSON.parse(
        toolText(
          await ownerClient.callTool({
            name: 'create_room',
            arguments: { name: 'Закрытая от чужого', accessType: 'CLOSED' },
          }),
        ),
      ) as { id: string };
      const hidden = await otherClient.callTool({
        name: 'get_room',
        arguments: { roomId: room.id },
      });

      expect(hidden.isError).toBe(true);
      expect(toolText(hidden)).toContain('не найдена');

      await expect(
        readerClient.callTool({
          name: 'create_room',
          arguments: { name: 'Нельзя' },
        }),
      ).rejects.toThrow(/scope/i);
    } finally {
      await ownerClient.close();
      await otherClient.close();
      await readerClient.close();
    }
  });

  it('отзывает access token клиента', async () => {
    const email = await registerUser('Отзыв');
    const session = await issueToken(email, 'rooms:read');
    const revoked = await app.inject({
      method: 'POST',
      url: '/oauth/revoke',
      payload: { token: session.accessToken },
    });

    expect(revoked.statusCode).toBe(200);
    await expect(connect(session.accessToken)).rejects.toThrow();
  });

  it('ведёт список подключённых приложений и отзывает доступ пользователя', async () => {
    const email = await registerUser('Аккаунт');
    const otherEmail = await registerUser('Чужой');
    const session = await issueToken(email, 'rooms:read meetings:write');
    const otherToken = await loginSite(otherEmail);
    const listed = await app.inject({
      method: 'GET',
      url: `/${prefix}/ai-assistants/clients`,
      headers: { authorization: `Bearer ${session.siteAccessToken}` },
    });

    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual([
      expect.objectContaining({
        id: session.clientId,
        name: 'E2E',
        scopes: ['rooms:read', 'meetings:write'],
      }),
    ]);

    const foreign = await app.inject({
      method: 'GET',
      url: `/${prefix}/ai-assistants/clients`,
      headers: { authorization: `Bearer ${otherToken}` },
    });

    expect(foreign.json()).toEqual([]);

    const stolen = await app.inject({
      method: 'POST',
      url: `/${prefix}/ai-assistants/browser-session`,
      headers: {
        authorization: `Bearer ${session.siteAccessToken}`,
        origin: 'https://evil.example',
      },
    });

    expect(stolen.statusCode).toBe(403);

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/${prefix}/ai-assistants/clients/${session.clientId}`,
      headers: {
        authorization: `Bearer ${session.siteAccessToken}`,
        origin: process.env.APP_URL!,
      },
    });
    const again = await app.inject({
      method: 'DELETE',
      url: `/${prefix}/ai-assistants/clients/${session.clientId}`,
      headers: {
        authorization: `Bearer ${session.siteAccessToken}`,
        origin: process.env.APP_URL!,
      },
    });

    expect(revoked.statusCode).toBe(204);
    expect(again.statusCode).toBe(204);
    await expect(connect(session.accessToken)).rejects.toThrow();

    const after = await app.inject({
      method: 'GET',
      url: `/${prefix}/ai-assistants/clients`,
      headers: { authorization: `Bearer ${session.siteAccessToken}` },
    });

    expect(after.json()).toEqual([]);
  });

  it('не даёт подтвердить чужой OAuth-запрос', async () => {
    const ownerEmail = await registerUser('Владелец запроса');
    const otherEmail = await registerUser('Чужой запрос');
    const registered = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: {
        client_name: 'E2E',
        redirect_uris: [REDIRECT],
      },
    });
    const clientId = registered.json().client_id as string;
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope: 'rooms:read',
        state: 'bind-state',
        resource,
      }).toString()}`,
    });
    const requestId = new URL(
      authorize.headers.location as string,
      'http://127.0.0.1',
    ).searchParams.get('requestId')!;
    const ownerToken = await loginSite(ownerEmail);
    const otherToken = await loginSite(otherEmail);
    const described = await app.inject({
      method: 'GET',
      url: `/${prefix}/ai-assistants/oauth-requests/${requestId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });

    expect(described.statusCode).toBe(200);

    const stolen = await app.inject({
      method: 'POST',
      url: `/${prefix}/ai-assistants/oauth-requests/${requestId}/approve`,
      headers: {
        authorization: `Bearer ${otherToken}`,
        origin: process.env.APP_URL!,
      },
    });

    expect(stolen.statusCode).toBe(404);
  });
});
