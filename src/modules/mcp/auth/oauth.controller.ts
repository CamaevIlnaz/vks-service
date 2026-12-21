import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isUUID } from 'class-validator';
import { Public } from '../../auth/decorators/public.decorator.js';
import { BrowserSessionService } from './browser-session.service.js';
import { ConfirmationService } from './confirmation.service.js';
import { OauthException } from './oauth.exception.js';
import { OauthService } from './oauth.service.js';
import { confirmPage, messagePage } from './oauth.pages.js';

@ApiTags('mcp-oauth')
@Public()
@Controller('oauth')
export class OauthController {
  constructor(
    private readonly oauth: OauthService,
    private readonly browser: BrowserSessionService,
    private readonly confirmations: ConfirmationService,
  ) {}

  @Get('authorize')
  @ApiOperation({
    summary: 'Старт OAuth 2.1 для MCP-клиента',
    description:
      'Проверяет параметры authorize, сохраняет контекст на сервере и перенаправляет на React /login или /oauth/consent с непрозрачным requestId.',
  })
  async authorize(
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const started = await this.oauth.startAuthorize(
        query,
        await this.userId(request),
      );

      reply.redirect(
        this.oauth.frontendContinueUrl(
          started.requestId,
          started.authenticated,
        ),
        302,
      );
    } catch (error) {
      this.sendOauthError(reply, error);
    }
  }

  @Post('token')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  @ApiOperation({ summary: 'Обмен authorization code или refresh token' })
  token(@Body() body: Record<string, unknown>, @Req() request: FastifyRequest) {
    return this.oauth.token(body, request.ip);
  }

  @Post('register')
  @ApiOperation({ summary: 'Динамическая регистрация публичного MCP-клиента' })
  register(@Body() body: Record<string, unknown>) {
    return this.oauth.register(body);
  }

  @Post('revoke')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Отзыв access или refresh token MCP' })
  async revoke(@Body() body: Record<string, unknown>): Promise<void> {
    await this.oauth.revoke(body);
  }

  @Get('confirm/:id')
  @ApiOperation({
    summary: 'Страница подтверждения разрушительного действия MCP',
  })
  async confirmForm(
    @Param('id') id: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const userId = await this.requireBrowser(
      request,
      reply,
      `/oauth/confirm/${id}`,
    );

    if (!userId) {
      return;
    }

    if (!isUUID(id)) {
      sendHtml(reply, messagePage('Запрос не найден', 'Запрос не найден'), 404);
      return;
    }

    try {
      const action = await this.confirmations.describe(id, userId);

      if (action.status !== 'PENDING') {
        sendHtml(
          reply,
          messagePage(
            'Запрос уже обработан',
            'Вернитесь в AI-клиент. Если действие ещё нужно, попросите повторить его.',
          ),
        );
        return;
      }

      sendHtml(
        reply,
        confirmPage({
          summary: action.summary,
          expiresAt: action.expiresAt.toISOString(),
          action: `/oauth/confirm/${id}`,
        }),
      );
    } catch (error) {
      sendHtml(
        reply,
        messagePage(
          'Запрос не найден',
          error instanceof Error ? error.message : 'Запрос не найден',
        ),
        404,
      );
    }
  }

  @Post('confirm/:id')
  @ApiOperation({ summary: 'Одобрить или отклонить действие MCP' })
  async confirm(
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const userId = await this.requireBrowser(
      request,
      reply,
      `/oauth/confirm/${id}`,
    );

    if (!userId || !isUUID(id)) {
      if (userId) {
        sendHtml(
          reply,
          messagePage('Запрос не найден', 'Запрос не найден'),
          404,
        );
      }

      return;
    }

    const decision = text(body.decision);

    if (decision !== 'approve' && decision !== 'reject') {
      sendHtml(
        reply,
        messagePage('Нет решения', 'Выберите подтверждение или отказ'),
        400,
      );
      return;
    }

    try {
      await this.confirmations.decide(id, userId, decision);
      sendHtml(
        reply,
        messagePage(
          decision === 'approve'
            ? 'Действие подтверждено'
            : 'Действие отклонено',
          decision === 'approve'
            ? 'Вернитесь в AI-клиент и повторите запрос: он выполнится с этим подтверждением.'
            : 'AI-клиент не сможет выполнить это действие по старому запросу.',
        ),
      );
    } catch (error) {
      sendHtml(
        reply,
        messagePage(
          'Не удалось подтвердить',
          error instanceof Error ? error.message : 'Не удалось подтвердить',
        ),
        400,
      );
    }
  }

  private userId(request: FastifyRequest): Promise<number | null> {
    return this.browser.read(request.cookies[this.browser.cookieName]);
  }

  private async requireBrowser(
    request: FastifyRequest,
    reply: FastifyReply,
    returnTo: string,
  ): Promise<number | null> {
    const userId = await this.userId(request);

    if (!userId) {
      reply.redirect(`/login?return_to=${encodeURIComponent(returnTo)}`, 302);
    }

    return userId;
  }

  private sendOauthError(reply: FastifyReply, error: unknown): void {
    if (error instanceof OauthException && error.redirectTo) {
      reply.redirect(error.redirectTo, 302);
      return;
    }

    const status = error instanceof OauthException ? error.getStatus() : 400;
    const body =
      error instanceof OauthException
        ? error.getResponse()
        : {
            error: 'invalid_request',
            error_description:
              error instanceof Error ? error.message : 'Запрос отклонён',
          };

    reply.status(status).header('Cache-Control', 'no-store').send(body);
  }
}

@ApiTags('mcp-oauth')
@Public()
@Controller('.well-known')
export class OauthMetadataController {
  constructor(private readonly oauth: OauthService) {}

  @Get('oauth-authorization-server')
  @Header('Cache-Control', 'public, max-age=3600')
  @ApiOperation({ summary: 'Метаданные authorization server для MCP' })
  metadata() {
    return this.oauth.metadata();
  }
}

function sendHtml(reply: FastifyReply, html: string, status = 200): void {
  reply
    .status(status)
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .header('X-Frame-Options', 'DENY')
    .header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
    )
    .header('X-Content-Type-Options', 'nosniff')
    .send(html);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}
