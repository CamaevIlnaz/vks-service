import { ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { MailService } from '../src/modules/mail/mail.service.js';
import {
  YandexOauthClient,
  YandexOauthError,
  type YandexProfile,
} from '../src/modules/auth/providers/yandex/yandex.client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const EMAIL_DOMAIN = 'yandex.e2e.vks.test';
const PASSWORD = 'correct-horse-battery';

let app: NestFastifyApplication;
let prisma: PrismaService;
let prefix: string;
let appUrl: string;
let redirectUri: string;
let ipCounter = 0;

interface IssuedCode {
  profile: YandexProfile;
  verifierChallenge?: string;
  used: boolean;
}

const issuedCodes = new Map<string, IssuedCode>();
const tokens = new Map<string, YandexProfile>();

const yandexClient = {
  async exchangeCode(code: string, codeVerifier: string) {
    const issued = issuedCodes.get(code);

    if (!issued || issued.used) {
      throw new YandexOauthError('Яндекс OAuth отклонил запрос');
    }

    const challenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    if (issued.verifierChallenge && issued.verifierChallenge !== challenge) {
      throw new YandexOauthError('Яндекс OAuth отклонил запрос');
    }

    issued.used = true;
    const accessToken = `yandex-token-${code}`;
    tokens.set(accessToken, issued.profile);

    return { accessToken };
  },

  async getProfile(accessToken: string) {
    const profile = tokens.get(accessToken);

    if (!profile) {
      throw new YandexOauthError('Некорректный профиль Яндекса');
    }

    return profile;
  },
};

function nextIp(): string {
  ipCounter += 1;
  return `10.1.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

function uniqueEmail(): string {
  return `user-${randomUUID()}@${EMAIL_DOMAIN}`;
}

function cookieValue(
  response: Awaited<ReturnType<NestFastifyApplication['inject']>>,
  name: string,
): string | undefined {
  return response.cookies.find((cookie) => cookie.name === name)?.value;
}

function startYandex(ip = nextIp()) {
  return app.inject({
    method: 'GET',
    url: `/${prefix}/auth/yandex`,
    remoteAddress: ip,
  });
}

function callback(
  query: Record<string, string>,
  cookies: Record<string, string> = {},
  ip = nextIp(),
) {
  const search = new URLSearchParams(query).toString();

  return app.inject({
    method: 'GET',
    url: `/${prefix}/auth/yandex/callback?${search}`,
    remoteAddress: ip,
    cookies,
  });
}

function issueCode(profile: YandexProfile, challenge?: string): string {
  const code = `code-${randomUUID()}`;
  issuedCodes.set(code, {
    profile,
    verifierChallenge: challenge,
    used: false,
  });

  return code;
}

function frontendLocation(error?: string): string {
  const url = new URL(appUrl);

  if (error) {
    url.searchParams.set('oauth_error', error);
  }

  return url.toString();
}

async function beginLogin() {
  const start = await startYandex();
  expect(start.statusCode).toBe(302);

  const location = new URL(start.headers.location as string);
  const cookie = cookieValue(start, 'yandex_oauth');

  expect(cookie).toBeDefined();

  return {
    start,
    cookie: cookie!,
    state: location.searchParams.get('state')!,
    challenge: location.searchParams.get('code_challenge')!,
    location,
  };
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(MailService)
    .useValue({
      sendPasswordReset: async () => undefined,
    })
    .overrideProvider(YandexOauthClient)
    .useValue(yandexClient)
    .compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
    { rawBody: true },
  );
  await setupApp(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  prisma = app.get(PrismaService);
  prefix = process.env.API_PREFIX!.replace(/^\/+|\/+$/g, '');
  appUrl = app.get(ConfigService).getOrThrow<string>('mail.appUrl');
  redirectUri = app.get(ConfigService).getOrThrow<string>('yandex.redirectUri');
});

beforeEach(() => {
  issuedCodes.clear();
  tokens.clear();
});

afterAll(async () => {
  await prisma?.user.deleteMany({
    where: { email: { endsWith: `@${EMAIL_DOMAIN}` } },
  });
  await app?.close();
});

describe('вход через Яндекс ID', () => {
  it('перенаправляет на Яндекс с state, PKCE S256 и нужными правами', async () => {
    const { start, location, cookie } = await beginLogin();

    expect(location.origin + location.pathname).toBe(
      'https://oauth.yandex.ru/authorize',
    );
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(location.searchParams.get('scope')).toBe('login:info,login:email');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('code_challenge')).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(location.searchParams.has('client_secret')).toBe(false);

    const oauthCookie = start.cookies.find(
      (item) => item.name === 'yandex_oauth',
    );
    expect(oauthCookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: `/${prefix}/auth/yandex`,
    });
    expect(cookie).toBeTruthy();
    expect(start.headers.location).not.toContain(
      process.env.YANDEX_CLIENT_SECRET,
    );
  });

  it('регистрирует нового пользователя и открывает обычную сессию', async () => {
    const email = uniqueEmail();
    const yandexId = `yandex-${randomUUID()}`;
    const login = await beginLogin();
    const code = issueCode(
      {
        id: yandexId,
        email,
        name: 'Яндекс Пользователь',
        clientId: process.env.YANDEX_CLIENT_ID!,
      },
      login.challenge,
    );

    const response = await callback(
      { code, state: login.state },
      { yandex_oauth: login.cookie },
    );

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(frontendLocation());
    expect(response.body).not.toContain('yandex-token');
    expect(cookieValue(response, 'yandex_oauth')).toBe('');

    const refreshCookie = response.cookies.find(
      (cookie) => cookie.name === 'refresh_token',
    );
    expect(refreshCookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: `/${prefix}/auth`,
    });

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.name).toBe('Яндекс Пользователь');
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);

    const account = await prisma.userOauthAccount.findUniqueOrThrow({
      where: {
        provider_providerUserId: {
          provider: 'yandex',
          providerUserId: yandexId,
        },
      },
    });
    expect(account.userId).toBe(user.id);

    const refreshed = await app.inject({
      method: 'POST',
      url: `/${prefix}/auth/refresh`,
      remoteAddress: nextIp(),
      cookies: { refresh_token: cookieValue(response, 'refresh_token')! },
      headers: { 'x-csrf-token': cookieValue(response, 'csrf_token')! },
    });

    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().user.id).toBe(user.id);
    expect(refreshed.json().user.email).toBe(email);

    const me = await app.inject({
      method: 'GET',
      url: `/${prefix}/users/me`,
      headers: { authorization: `Bearer ${refreshed.json().accessToken}` },
    });
    expect(me.statusCode).toBe(200);
  });

  it('авторизует существующего пользователя по Яндекс ID', async () => {
    const email = uniqueEmail();
    const registered = await app.inject({
      method: 'POST',
      url: `/${prefix}/auth/register`,
      remoteAddress: nextIp(),
      payload: { email, password: PASSWORD, name: 'Тест' },
    });
    expect(registered.statusCode).toBe(201);
    const userId = registered.json().user.id as number;
    const yandexId = `yandex-${randomUUID()}`;

    await prisma.userOauthAccount.create({
      data: {
        userId,
        provider: 'yandex',
        providerUserId: yandexId,
      },
    });

    const login = await beginLogin();
    const code = issueCode(
      {
        id: yandexId,
        email: `other-${email}`,
        name: 'Другое имя',
        clientId: process.env.YANDEX_CLIENT_ID!,
      },
      login.challenge,
    );

    const response = await callback(
      { code, state: login.state },
      { yandex_oauth: login.cookie },
    );

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(frontendLocation());

    const refreshed = await app.inject({
      method: 'POST',
      url: `/${prefix}/auth/refresh`,
      remoteAddress: nextIp(),
      cookies: { refresh_token: cookieValue(response, 'refresh_token')! },
      headers: { 'x-csrf-token': cookieValue(response, 'csrf_token')! },
    });

    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().user.id).toBe(userId);
    expect(refreshed.json().user.email).toBe(email);
    expect(refreshed.json().user.name).toBe('Тест');

    const passwordLogin = await app.inject({
      method: 'POST',
      url: `/${prefix}/auth/login`,
      remoteAddress: nextIp(),
      payload: { email, password: PASSWORD },
    });
    expect(passwordLogin.statusCode).toBe(200);
  });

  it('не объединяет аккаунты по совпадению email', async () => {
    const email = uniqueEmail();
    const registered = await app.inject({
      method: 'POST',
      url: `/${prefix}/auth/register`,
      remoteAddress: nextIp(),
      payload: { email, password: PASSWORD, name: 'Тест' },
    });
    const userId = registered.json().user.id as number;
    const login = await beginLogin();
    const code = issueCode(
      {
        id: `yandex-${randomUUID()}`,
        email,
        name: 'Яндекс',
        clientId: process.env.YANDEX_CLIENT_ID!,
      },
      login.challenge,
    );

    const response = await callback(
      { code, state: login.state },
      { yandex_oauth: login.cookie },
    );

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(frontendLocation('yandex_failed'));
    expect(cookieValue(response, 'refresh_token')).toBeUndefined();
    expect(await prisma.user.count({ where: { email } })).toBe(1);
    expect(await prisma.userOauthAccount.count({ where: { userId } })).toBe(0);
  });

  it('отклоняет некорректный state и не создаёт сессию', async () => {
    const login = await beginLogin();
    const code = issueCode({
      id: `yandex-${randomUUID()}`,
      email: uniqueEmail(),
      name: 'Яндекс',
      clientId: process.env.YANDEX_CLIENT_ID!,
    });

    const response = await callback(
      { code, state: 'forged-state-value-that-does-not-match-cookie' },
      { yandex_oauth: login.cookie },
    );

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(frontendLocation('yandex_failed'));
    expect(cookieValue(response, 'refresh_token')).toBeUndefined();
    expect(issuedCodes.get(code)?.used).toBe(false);
  });

  it('повторный callback не открывает вторую сессию', async () => {
    const email = uniqueEmail();
    const login = await beginLogin();
    const code = issueCode(
      {
        id: `yandex-${randomUUID()}`,
        email,
        name: 'Яндекс',
        clientId: process.env.YANDEX_CLIENT_ID!,
      },
      login.challenge,
    );

    const first = await callback(
      { code, state: login.state },
      { yandex_oauth: login.cookie },
    );
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe(frontendLocation());
    expect(cookieValue(first, 'refresh_token')).toBeDefined();

    const repeated = await callback(
      { code, state: login.state },
      { yandex_oauth: login.cookie },
    );

    expect(repeated.statusCode).toBe(302);
    expect(repeated.headers.location).toBe(frontendLocation('yandex_failed'));
    expect(cookieValue(repeated, 'refresh_token')).toBeUndefined();
    expect(await prisma.user.count({ where: { email } })).toBe(1);
    expect(
      await prisma.authSession.count({
        where: { user: { email } },
      }),
    ).toBe(1);
  });

  it('обрабатывает отмену входа на стороне Яндекса', async () => {
    const login = await beginLogin();

    const response = await callback(
      { error: 'access_denied', state: login.state },
      { yandex_oauth: login.cookie },
    );

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(
      frontendLocation('yandex_cancelled'),
    );
    expect(cookieValue(response, 'refresh_token')).toBeUndefined();
  });
});
