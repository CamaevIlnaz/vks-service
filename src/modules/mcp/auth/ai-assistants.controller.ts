import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from '../../auth/auth.types.js';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { BrowserSessionService } from './browser-session.service.js';
import { AiAssistantClientDto } from './dto/ai-assistant-client.dto.js';
import { OauthDecisionDto, OauthRequestDto } from './dto/oauth-request.dto.js';
import { OauthService } from './oauth.service.js';
import { allowedSiteOrigins, assertAllowedOrigin } from './same-origin.js';

@ApiTags('ai-assistants')
@ApiBearerAuth()
@Controller('ai-assistants')
export class AiAssistantsController {
  private readonly origins: Set<string>;

  constructor(
    private readonly oauth: OauthService,
    private readonly browser: BrowserSessionService,
    configService: ConfigService,
  ) {
    this.origins = allowedSiteOrigins(
      configService.getOrThrow<string>('mcp.origin'),
      configService.getOrThrow<string[]>('app.corsOrigins'),
    );
  }

  @Post('browser-session')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Браузерная сессия для продолжения OAuth MCP',
    description:
      'Проверяет Bearer-токен сайта и ставит HttpOnly cookie mcp_browser. Исходный access token в cookie не сохраняется.',
  })
  @ApiNoContentResponse({
    description: 'Cookie mcp_browser установлена',
  })
  @ApiUnauthorizedResponse({
    description: 'Нет или недействителен access token',
  })
  @ApiForbiddenResponse({
    description: 'Запрос с недопустимого origin',
  })
  async createBrowserSession(
    @CurrentUser() user: AuthUser,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    assertAllowedOrigin(request, this.origins);
    reply.setCookie(
      this.browser.cookieName,
      await this.browser.issue(user.id),
      this.browser.cookieOptions(),
    );
    reply.header('Cache-Control', 'no-store');
  }

  @Get('oauth-requests/:requestId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Данные OAuth-запроса для экрана согласия' })
  @ApiParam({ name: 'requestId', format: 'uuid' })
  @ApiOkResponse({ type: OauthRequestDto })
  @ApiUnauthorizedResponse({
    description: 'Нет или недействителен access token',
  })
  @ApiNotFoundResponse({ description: 'Запрос не найден' })
  describeRequest(
    @CurrentUser() user: AuthUser,
    @Param('requestId', new ParseUUIDPipe()) requestId: string,
  ): Promise<OauthRequestDto> {
    return this.oauth.describeRequest(requestId, user.id);
  }

  @Post('oauth-requests/:requestId/approve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Разрешить доступ MCP-клиенту' })
  @ApiParam({ name: 'requestId', format: 'uuid' })
  @ApiOkResponse({ type: OauthDecisionDto })
  @ApiUnauthorizedResponse({
    description: 'Нет или недействителен access token',
  })
  @ApiForbiddenResponse({
    description: 'Запрос с недопустимого origin',
  })
  @ApiNotFoundResponse({ description: 'Запрос не найден' })
  async approveRequest(
    @CurrentUser() user: AuthUser,
    @Param('requestId', new ParseUUIDPipe()) requestId: string,
    @Req() request: FastifyRequest,
  ): Promise<OauthDecisionDto> {
    assertAllowedOrigin(request, this.origins);

    return {
      redirectTo: await this.oauth.approveRequest(requestId, user.id),
    };
  }

  @Post('oauth-requests/:requestId/deny')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Отклонить доступ MCP-клиенту' })
  @ApiParam({ name: 'requestId', format: 'uuid' })
  @ApiOkResponse({ type: OauthDecisionDto })
  @ApiUnauthorizedResponse({
    description: 'Нет или недействителен access token',
  })
  @ApiForbiddenResponse({
    description: 'Запрос с недопустимого origin',
  })
  @ApiNotFoundResponse({ description: 'Запрос не найден' })
  async denyRequest(
    @CurrentUser() user: AuthUser,
    @Param('requestId', new ParseUUIDPipe()) requestId: string,
    @Req() request: FastifyRequest,
  ): Promise<OauthDecisionDto> {
    assertAllowedOrigin(request, this.origins);

    return {
      redirectTo: await this.oauth.denyRequest(requestId, user.id),
    };
  }

  @Get('clients')
  @ApiOperation({
    summary: 'Подключённые AI-приложения текущего пользователя',
  })
  @ApiOkResponse({ type: AiAssistantClientDto, isArray: true })
  @ApiUnauthorizedResponse({
    description: 'Нет или недействителен access token',
  })
  listClients(@CurrentUser() user: AuthUser): Promise<AiAssistantClientDto[]> {
    return this.oauth.listClients(user.id);
  }

  @Delete('clients/:clientId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Отозвать доступ AI-приложения у текущего пользователя',
    description:
      'Отзывает разрешения и токены клиента только у текущего пользователя. Регистрация OAuth-клиента сохраняется. Повторный отзыв безопасен.',
  })
  @ApiParam({ name: 'clientId', format: 'uuid' })
  @ApiNoContentResponse({ description: 'Доступ отозван' })
  @ApiUnauthorizedResponse({
    description: 'Нет или недействителен access token',
  })
  @ApiForbiddenResponse({
    description: 'Запрос с недопустимого origin',
  })
  async revokeClient(
    @CurrentUser() user: AuthUser,
    @Param('clientId', new ParseUUIDPipe()) clientId: string,
    @Req() request: FastifyRequest,
  ): Promise<void> {
    assertAllowedOrigin(request, this.origins);
    await this.oauth.revokeClient(user.id, clientId);
  }
}
