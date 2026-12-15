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
import { OauthService, isSafeReturnTo } from './oauth.service.js';
import {
  clientsPage,
  confirmPage,
  consentPage,
  loginPage,
  messagePage,
} from './oauth.pages.js';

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
  @ApiOperation({ summary: 'Экран согласия OAuth 2.1 для MCP-клиента' })
  async authorize(
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnTo = request.url.split(' ')[0] ?? '/oauth/authorize';

    try {
      const view = await this.oauth.beginAuthorize(
        query,
        this.userId(request),
        returnTo.startsWith('/oauth/authorize?')
          ? returnTo
          : '/oauth/authorize',
      );

      if (view.kind === 'login') {
        sendHtml(reply, loginPage(view.returnTo));
        return;
      }

      sendHtml(
        reply,
        consentPage({
          clientName: view.clientName,
          scopes: view.scopes,
          fields: view.fields,
        }),
      );
    } catch (error) {
      this.sendOauthError(reply, error);
    }
  }

  @Post('authorize')
  @ApiOperation({ summary: 'Решение пользователя по доступу MCP-клиента' })
  async decide(
    @Query() query: Record<string, unknown>,
    @Body() body: Record<string, unknown>,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const userId = this.userId(request);
    const returnTo = request.url;

    if (!userId) {
      reply.redirect(
        `/oauth/login?return_to=${encodeURIComponent(returnTo)}`,
        302,
      );
      return;
    }

    try {
      const location = await this.oauth.completeAuthorize(
        authorizeFields(query, body),
        userId,
        text(body.decision),
      );

      reply.redirect(location, 302);
    } catch (error) {
      this.sendOauthError(reply, error);
    }
  }

  @Get('login')
  @ApiOperation({ summary: 'Вход существующей учётной записью для OAuth MCP' })
  loginForm(
    @Query('return_to') returnTo: string | undefined,
    @Res() reply: FastifyReply,
  ): void {
    const target = isSafeReturnTo(returnTo ?? '')
      ? returnTo!
      : '/oauth/clients';

    sendHtml(reply, loginPage(target));
  }

  @Post('login')
  @ApiOperation({ summary: 'Проверка пароля и вход в браузерный шаг OAuth' })
  async login(
    @Body() body: Record<string, unknown>,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnTo = text(body.return_to) ?? '';
    const target = isSafeReturnTo(returnTo) ? returnTo : '/oauth/clients';

    try {
      const user = await this.oauth.login(
        text(body.email) ?? '',
        text(body.password) ?? '',
        request.ip,
      );

      reply.setCookie(
        this.browser.cookieName,
        this.browser.issue(user.id),
        this.browser.cookieOptions(),
      );
      reply.redirect(target, 302);
    } catch (error) {
      const message =
        error instanceof OauthException
          ? descriptionOf(error)
          : error instanceof Error
            ? error.message
            : 'Не удалось войти';

      sendHtml(reply, loginPage(target, message));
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

  @Get('clients')
  @ApiOperation({ summary: 'Список AI-клиентов текущего пользователя' })
  async clients(
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const userId = this.userId(request);

    if (!userId) {
      reply.redirect('/oauth/login?return_to=%2Foauth%2Fclients', 302);
      return;
    }

    sendHtml(reply, clientsPage(await this.oauth.listClients(userId)));
  }

  @Post('clients/:clientId/revoke')
  @ApiOperation({ summary: 'Отозвать доступ AI-клиента' })
  async revokeClient(
    @Param('clientId') clientId: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const userId = this.userId(request);

    if (!userId) {
      reply.redirect('/oauth/login?return_to=%2Foauth%2Fclients', 302);
      return;
    }

    if (isUUID(clientId)) {
      await this.oauth.revokeClient(userId, clientId);
    }

    reply.redirect('/oauth/clients', 302);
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
    const userId = this.requireBrowser(request, reply, `/oauth/confirm/${id}`);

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
    const userId = this.requireBrowser(request, reply, `/oauth/confirm/${id}`);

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

  private userId(request: FastifyRequest): number | null {
    return this.browser.read(request.cookies[this.browser.cookieName]);
  }

  private requireBrowser(
    request: FastifyRequest,
    reply: FastifyReply,
    returnTo: string,
  ): number | null {
    const userId = this.userId(request);

    if (!userId) {
      reply.redirect(
        `/oauth/login?return_to=${encodeURIComponent(returnTo)}`,
        302,
      );
    }

    return userId;
  }

  private sendOauthError(reply: FastifyReply, error: unknown): void {
    if (error instanceof OauthException && error.redirectTo) {
      reply.redirect(error.redirectTo, 302);
      return;
    }

    const status = error instanceof OauthException ? error.getStatus() : 400;
    const message =
      error instanceof Error ? descriptionOf(error) : 'Запрос отклонён';

    sendHtml(reply, messagePage('Запрос отклонён', message), status);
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
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    )
    .header('X-Content-Type-Options', 'nosniff')
    .send(html);
}

const AUTHORIZE_FIELDS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'scope',
  'state',
  'resource',
] as const;

/** Query остаётся для клиентов, которые шлют параметры в адресе. Форма кладёт их в тело: Chrome блокирует form-action с query. */
function authorizeFields(
  query: Record<string, unknown>,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};

  for (const key of AUTHORIZE_FIELDS) {
    const value = text(query[key]) ?? text(body[key]);

    if (value) {
      fields[key] = value;
    }
  }

  return fields;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function descriptionOf(error: OauthException | Error): string {
  if (error instanceof OauthException) {
    const body = error.getResponse();

    if (body && typeof body === 'object' && 'error_description' in body) {
      const description = (body as { error_description: unknown })
        .error_description;

      if (typeof description === 'string') {
        return description;
      }
    }
  }

  return error.message;
}
