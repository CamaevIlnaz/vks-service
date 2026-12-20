import { Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiFoundResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  CSRF_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_TTL_SECONDS,
} from '../../auth.constants.js';
import type { ClientMeta, IssuedTokens } from '../../auth.types.js';
import { Public } from '../../decorators/public.decorator.js';
import {
  YANDEX_OAUTH_COOKIE,
  YANDEX_OAUTH_TTL_SECONDS,
} from './yandex.constants.js';
import {
  YandexAuthService,
  type YandexCallbackQuery,
} from './yandex.service.js';

const MINUTE_MS = 60_000;

@ApiTags('auth')
@Public()
@Controller('auth')
export class YandexAuthController {
  private readonly refreshCookieOptions: CookieSerializeOptions;
  private readonly csrfCookieOptions: CookieSerializeOptions;
  private readonly oauthCookieOptions: CookieSerializeOptions;

  constructor(
    private readonly yandexAuth: YandexAuthService,
    configService: ConfigService,
  ) {
    const apiPrefix = configService.getOrThrow<string>('app.apiPrefix');
    const sessionBase = {
      secure: true,
      sameSite: 'strict',
      maxAge: REFRESH_TOKEN_TTL_SECONDS,
    } as const;

    this.refreshCookieOptions = {
      ...sessionBase,
      httpOnly: true,
      path: `/${apiPrefix}/auth`,
    };
    this.csrfCookieOptions = { ...sessionBase, httpOnly: false, path: '/' };
    // SameSite=Lax: callback — переход верхнего уровня с сайта Яндекса.
    this.oauthCookieOptions = {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: `/${apiPrefix}/auth/yandex`,
      maxAge: YANDEX_OAUTH_TTL_SECONDS,
    };
  }

  @Get('yandex')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 20, ttl: MINUTE_MS } })
  @ApiOperation({ summary: 'Перенаправление на авторизацию Яндекс ID' })
  @ApiFoundResponse({
    description: 'Перенаправление на oauth.yandex.ru с state и PKCE',
  })
  @ApiTooManyRequestsResponse({ description: 'Слишком много запросов' })
  start(@Res() reply: FastifyReply): void {
    const started = this.yandexAuth.begin();

    reply.setCookie(
      YANDEX_OAUTH_COOKIE,
      started.cookieValue,
      this.oauthCookieOptions,
    );
    reply.header('Cache-Control', 'no-store');
    void reply.redirect(started.authorizeUrl, 302);
  }

  @Get('yandex/callback')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 20, ttl: MINUTE_MS } })
  @ApiOperation({ summary: 'Обработка OAuth callback Яндекс ID' })
  @ApiQuery({ name: 'code', required: false })
  @ApiQuery({ name: 'state', required: false })
  @ApiQuery({ name: 'error', required: false })
  @ApiFoundResponse({
    description:
      'Сессия приложения установлена в cookie, браузер перенаправлен на frontend',
  })
  @ApiTooManyRequestsResponse({ description: 'Слишком много запросов' })
  async callback(
    @Query() query: YandexCallbackQuery,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const result = await this.yandexAuth.complete(
      query,
      request.cookies[YANDEX_OAUTH_COOKIE],
      clientMeta(request),
    );

    reply.clearCookie(YANDEX_OAUTH_COOKIE, this.oauthCookieOptions);
    reply.header('Cache-Control', 'no-store');

    if (!result.ok) {
      void reply.redirect(this.yandexAuth.frontendUrl(result.error), 302);
      return;
    }

    this.sendSessionCookies(reply, result.tokens);
    void reply.redirect(this.yandexAuth.frontendUrl(), 302);
  }

  private sendSessionCookies(reply: FastifyReply, tokens: IssuedTokens): void {
    reply.setCookie(
      REFRESH_TOKEN_COOKIE,
      tokens.refreshToken,
      this.refreshCookieOptions,
    );
    reply.setCookie(
      CSRF_TOKEN_COOKIE,
      tokens.csrfToken,
      this.csrfCookieOptions,
    );
  }
}

function clientMeta(request: FastifyRequest): ClientMeta {
  return {
    ipAddress: request.ip || null,
    userAgent: request.headers['user-agent']?.slice(0, 512) ?? null,
  };
}
