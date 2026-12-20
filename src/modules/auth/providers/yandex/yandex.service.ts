import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  Prisma,
  User,
  UserStatus,
} from '../../../../generated/prisma/client.js';
import { PrismaService } from '../../../../prisma/prisma.service.js';
import { UsersService } from '../../../users/users.service.js';
import type { ClientMeta, IssuedTokens } from '../../auth.types.js';
import { AuthService } from '../../auth.service.js';
import { safeEqual } from '../../tokens.service.js';
import {
  YANDEX_AUTHORIZE_URL,
  YANDEX_OAUTH_ERROR_CANCELLED,
  YANDEX_OAUTH_ERROR_FAILED,
  YANDEX_OAUTH_TTL_SECONDS,
  YANDEX_PROVIDER,
  YANDEX_SCOPE,
} from './yandex.constants.js';
import {
  YandexOauthClient,
  YandexOauthError,
  type YandexProfile,
} from './yandex.client.js';

const ARGON2_OPTIONS = { type: argon2.argon2id } as const;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;

interface OauthAttempt {
  state: string;
  verifier: string;
  exp: number;
}

export interface YandexCallbackQuery {
  code?: unknown;
  state?: unknown;
  error?: unknown;
}

export type YandexCallbackResult =
  { ok: true; tokens: IssuedTokens } | { ok: false; error: string };

@Injectable()
export class YandexAuthService {
  private readonly logger = new Logger(YandexAuthService.name);
  private readonly clientId: string;
  private readonly redirectUri: string;
  private readonly appUrl: string;
  private readonly cookieKey: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly usersService: UsersService,
    private readonly authService: AuthService,
    private readonly yandexOauth: YandexOauthClient,
    configService: ConfigService,
  ) {
    this.clientId = configService.getOrThrow<string>('yandex.clientId');
    this.redirectUri = configService.getOrThrow<string>('yandex.redirectUri');
    this.appUrl = configService.getOrThrow<string>('mail.appUrl');
    this.cookieKey = createHash('sha256')
      .update(
        `yandex-oauth\0${configService.getOrThrow<string>('auth.csrfSecret')}`,
      )
      .digest('hex');
  }

  begin(): { authorizeUrl: string; cookieValue: string } {
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const cookieValue = this.signAttempt({
      state,
      verifier,
      exp: Math.floor(Date.now() / 1000) + YANDEX_OAUTH_TTL_SECONDS,
    });

    const url = new URL(YANDEX_AUTHORIZE_URL);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('scope', YANDEX_SCOPE);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');

    return { authorizeUrl: url.toString(), cookieValue };
  }

  frontendUrl(error?: string): string {
    const url = new URL(this.appUrl);

    if (error) {
      url.searchParams.set('oauth_error', error);
    }

    return url.toString();
  }

  async complete(
    query: YandexCallbackQuery,
    cookieValue: string | undefined,
    meta: ClientMeta,
  ): Promise<YandexCallbackResult> {
    const attempt = this.readAttempt(cookieValue);
    const state = singleQueryValue(query.state);

    if (!attempt || !state || !safeEqual(attempt.state, state)) {
      return { ok: false, error: YANDEX_OAUTH_ERROR_FAILED };
    }

    const error = singleQueryValue(query.error);

    if (error) {
      return {
        ok: false,
        error:
          error === 'access_denied'
            ? YANDEX_OAUTH_ERROR_CANCELLED
            : YANDEX_OAUTH_ERROR_FAILED,
      };
    }

    const code = singleQueryValue(query.code);

    if (!code) {
      return { ok: false, error: YANDEX_OAUTH_ERROR_FAILED };
    }

    try {
      const token = await this.yandexOauth.exchangeCode(code, attempt.verifier);
      const profile = await this.yandexOauth.getProfile(token.accessToken);

      if (profile.clientId && profile.clientId !== this.clientId) {
        return { ok: false, error: YANDEX_OAUTH_ERROR_FAILED };
      }

      const user = await this.resolveUser(profile);

      if (user.status !== UserStatus.ACTIVE) {
        return { ok: false, error: YANDEX_OAUTH_ERROR_FAILED };
      }

      return {
        ok: true,
        tokens: await this.authService.issueSession(user, meta),
      };
    } catch (caught) {
      const reason =
        caught instanceof Error ? caught.message : 'неизвестная ошибка';
      this.logger.warn(`Вход через Яндекс ID не выполнен: ${reason}`);
      return { ok: false, error: YANDEX_OAUTH_ERROR_FAILED };
    }
  }

  private async resolveUser(profile: YandexProfile): Promise<User> {
    const linked = await this.prisma.userOauthAccount.findUnique({
      where: {
        provider_providerUserId: {
          provider: YANDEX_PROVIDER,
          providerUserId: profile.id,
        },
      },
      include: { user: true },
    });

    if (linked) {
      return linked.user;
    }

    if (!profile.email || !isEmail(profile.email)) {
      throw new YandexOauthError('Яндекс не вернул email');
    }

    // Совпадение email не означает тот же аккаунт: привязка только после отдельного подтверждения.
    if (await this.usersService.findByEmail(profile.email)) {
      throw new YandexOauthError(
        'Email уже занят, автоматическая привязка запрещена',
      );
    }

    const passwordHash = await argon2.hash(
      randomBytes(32).toString('hex'),
      ARGON2_OPTIONS,
    );

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: profile.email!,
            passwordHash,
            name: profile.name,
            emailVerifiedAt: new Date(),
          },
        });

        await tx.userOauthAccount.create({
          data: {
            userId: user.id,
            provider: YANDEX_PROVIDER,
            providerUserId: profile.id,
          },
        });

        return user;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.prisma.userOauthAccount.findUnique({
          where: {
            provider_providerUserId: {
              provider: YANDEX_PROVIDER,
              providerUserId: profile.id,
            },
          },
          include: { user: true },
        });

        if (raced) {
          return raced.user;
        }
      }

      throw error;
    }
  }

  private signAttempt(attempt: OauthAttempt): string {
    const payload = Buffer.from(JSON.stringify(attempt), 'utf8').toString(
      'base64url',
    );
    const signature = createHmac('sha256', this.cookieKey)
      .update(payload)
      .digest('base64url');

    return `${payload}.${signature}`;
  }

  private readAttempt(cookieValue: string | undefined): OauthAttempt | null {
    if (!cookieValue) {
      return null;
    }

    const [payload, signature, extra] = cookieValue.split('.');

    if (!payload || !signature || extra !== undefined) {
      return null;
    }

    const expected = createHmac('sha256', this.cookieKey)
      .update(payload)
      .digest('base64url');

    if (!safeEqual(expected, signature)) {
      return null;
    }

    try {
      const parsed = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as Partial<OauthAttempt>;

      if (
        typeof parsed.state !== 'string' ||
        !STATE_PATTERN.test(parsed.state) ||
        typeof parsed.verifier !== 'string' ||
        !VERIFIER_PATTERN.test(parsed.verifier) ||
        typeof parsed.exp !== 'number' ||
        parsed.exp * 1000 <= Date.now()
      ) {
        return null;
      }

      return {
        state: parsed.state,
        verifier: parsed.verifier,
        exp: parsed.exp,
      };
    } catch {
      return null;
    }
  }
}

function singleQueryValue(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  return trimmed ? trimmed : null;
}

function isEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
