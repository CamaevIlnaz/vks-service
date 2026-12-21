import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserStatus } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import { isUUID } from 'class-validator';
import { pkceS256, randomToken, sha256 } from '../common/mcp-crypto.js';
import {
  ACCESS_TOKEN_PREFIX,
  MCP_SCOPES,
  REFRESH_TOKEN_PREFIX,
  type McpScope,
} from '../common/mcp-scopes.js';
import { OauthException } from './oauth.exception.js';

const BLOCKED_SCHEMES = new Set([
  'javascript',
  'data',
  'file',
  'blob',
  'vbscript',
  'about',
]);
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: McpScope[];
  state?: string;
  resource: string;
}

export interface OauthRequestView {
  requestId: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  expiresAt: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

@Injectable()
export class OauthService {
  private readonly logger = new Logger(OauthService.name);
  private readonly tokenAttempts = new AttemptWindow(60, 60_000);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  metadata() {
    const issuer = this.configService.getOrThrow<string>('mcp.issuer');

    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...MCP_SCOPES],
    };
  }

  async register(body: Record<string, unknown>) {
    const name = clipName(text(body.client_name) ?? 'AI-клиент');
    const redirectUris = stringList(body.redirect_uris);

    if (redirectUris.length === 0 || redirectUris.length > 10) {
      throw new OauthException(
        'invalid_client_metadata',
        'Нужен список redirect_uris от 1 до 10 адресов',
      );
    }

    if (redirectUris.some((uri) => !isAllowedRedirectUri(uri))) {
      throw new OauthException(
        'invalid_redirect_uri',
        'redirect_uri должен быть https, loopback http или собственная схема приложения',
      );
    }

    const grants = stringList(body.grant_types);
    const responses = stringList(body.response_types);
    const authMethod = text(body.token_endpoint_auth_method);

    if (
      grants.some(
        (grant) => grant !== 'authorization_code' && grant !== 'refresh_token',
      ) ||
      responses.some((response) => response !== 'code') ||
      (authMethod !== undefined && authMethod !== 'none')
    ) {
      throw new OauthException(
        'invalid_client_metadata',
        'Поддерживаются только public-клиенты: authorization code, PKCE S256 и token_endpoint_auth_method=none',
      );
    }

    const client = await this.prisma.mcpOAuthClient.create({
      data: { name, redirectUris },
    });

    this.logger.log(`Зарегистрирован MCP-клиент ${client.id}`);

    return {
      client_id: client.id,
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    };
  }

  async startAuthorize(
    query: Record<string, unknown>,
    userId: number | null,
  ): Promise<{ requestId: string; authenticated: boolean }> {
    const request = await this.parseAuthorize(query);
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() +
        this.configService.getOrThrow<number>(
          'mcp.authorizeRequestTtlSeconds',
        ) *
          1000,
    );

    await this.prisma.mcpAuthorizationRequest.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    const stored = await this.prisma.mcpAuthorizationRequest.create({
      data: {
        clientId: request.clientId,
        userId,
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
        scopes: request.scopes.join(' '),
        state: request.state,
        resource: request.resource,
        expiresAt,
      },
    });

    return { requestId: stored.id, authenticated: userId !== null };
  }

  frontendContinueUrl(requestId: string, authenticated: boolean): string {
    const path = authenticated ? '/oauth/consent' : '/login';

    return `${path}?requestId=${encodeURIComponent(requestId)}`;
  }

  async describeRequest(
    requestId: string,
    userId: number,
  ): Promise<OauthRequestView> {
    const stored = await this.requireOpenRequest(requestId, userId);
    const client = await this.requireClient(
      stored.clientId,
      stored.redirectUri,
    );

    return {
      requestId: stored.id,
      clientId: client.id,
      clientName: client.name,
      scopes: stored.scopes.split(' ').filter(Boolean),
      expiresAt: stored.expiresAt.toISOString(),
    };
  }

  async approveRequest(requestId: string, userId: number): Promise<string> {
    const stored = await this.consumeRequest(requestId, userId);
    const request = this.toAuthorizeRequest(stored);
    const client = await this.requireClient(
      request.clientId,
      request.redirectUri,
    );
    const code = randomToken();
    const expiresAt = new Date(
      Date.now() +
        this.configService.getOrThrow<number>('mcp.codeTtlSeconds') * 1000,
    );

    await this.prisma.mcpAuthorizationCode.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    await this.prisma.mcpAuthorizationCode.create({
      data: {
        codeHash: sha256(code),
        clientId: client.id,
        userId,
        redirectUri: request.redirectUri,
        codeChallenge: request.codeChallenge,
        scopes: request.scopes.join(' '),
        resource: this.resource(),
        expiresAt,
      },
    });
    this.logger.log(
      `user=${userId} client=${client.id} выдал authorization code`,
    );

    return redirectWith(request.redirectUri, {
      code,
      ...(request.state ? { state: request.state } : {}),
    });
  }

  async denyRequest(requestId: string, userId: number): Promise<string> {
    const stored = await this.consumeRequest(requestId, userId);

    return this.errorRedirect(
      this.toAuthorizeRequest(stored),
      'access_denied',
      'Пользователь отклонил доступ',
    );
  }

  async token(
    body: Record<string, unknown>,
    ip: string,
  ): Promise<TokenResponse> {
    if (!this.tokenAttempts.allow(ip)) {
      throw new OauthException(
        'temporarily_unavailable',
        'Слишком много запросов токена',
        429,
      );
    }

    const grant = text(body.grant_type);

    if (grant === 'authorization_code') {
      return this.exchangeCode(body);
    }

    if (grant === 'refresh_token') {
      return this.refresh(body);
    }

    throw new OauthException(
      'unsupported_grant_type',
      'Поддерживаются authorization_code и refresh_token',
    );
  }

  async revoke(body: Record<string, unknown>): Promise<void> {
    const token = text(body.token);

    if (!token) {
      return;
    }

    const hash = sha256(token);
    const now = new Date();

    if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
      await this.prisma.mcpAccessToken.updateMany({
        where: { tokenHash: hash, revokedAt: null },
        data: { revokedAt: now },
      });
      return;
    }

    if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
      const grant = await this.prisma.mcpOAuthGrant.findUnique({
        where: { refreshHash: hash },
      });

      if (grant) {
        await this.revokeChain(grant.id);
      }
    }
  }

  async listClients(userId: number) {
    const grants = await this.prisma.mcpOAuthGrant.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { client: true },
      orderBy: { createdAt: 'desc' },
    });
    const seen = new Set<string>();

    return grants.flatMap((grant) => {
      if (seen.has(grant.clientId) || grant.client.revokedAt) {
        return [];
      }

      seen.add(grant.clientId);

      return [
        {
          id: grant.clientId,
          name: grant.client.name,
          scopes: grant.scopes.split(' ').filter(Boolean),
          createdAt: grant.createdAt.toISOString(),
        },
      ];
    });
  }

  async revokeClient(userId: number, clientId: string): Promise<void> {
    const now = new Date();
    const grants = await this.prisma.mcpOAuthGrant.findMany({
      where: { userId, clientId, revokedAt: null },
      select: { id: true },
    });

    await this.prisma.$transaction([
      this.prisma.mcpOAuthGrant.updateMany({
        where: { userId, clientId, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.mcpAccessToken.updateMany({
        where: { userId, clientId, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    this.logger.log(
      `user=${userId} client=${clientId} отозвал доступ, grants=${grants.length}`,
    );
  }

  private async exchangeCode(
    body: Record<string, unknown>,
  ): Promise<TokenResponse> {
    const clientId = text(body.client_id);
    const code = text(body.code);
    const redirectUri = text(body.redirect_uri);
    const verifier = text(body.code_verifier);

    if (!clientId || !code || !redirectUri || !verifier) {
      throw new OauthException(
        'invalid_request',
        'Нужны client_id, code, redirect_uri и code_verifier',
      );
    }

    this.assertResource(body.resource);

    if (!VERIFIER_PATTERN.test(verifier)) {
      throw new OauthException('invalid_request', 'Некорректный code_verifier');
    }

    const row = await this.prisma.mcpAuthorizationCode.findUnique({
      where: { codeHash: sha256(code) },
      include: { client: true, user: true },
    });
    const now = new Date();

    if (
      !row ||
      row.usedAt ||
      row.expiresAt <= now ||
      row.clientId !== clientId ||
      row.redirectUri !== redirectUri ||
      row.client.revokedAt ||
      row.user.status !== UserStatus.ACTIVE ||
      row.resource !== this.resource()
    ) {
      throw new OauthException(
        'invalid_grant',
        'Код авторизации недействителен',
      );
    }

    const challenge = pkceS256(verifier);

    if (challenge !== row.codeChallenge) {
      throw new OauthException('invalid_grant', 'PKCE не совпал');
    }

    const consumed = await this.prisma.mcpAuthorizationCode.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: now },
    });

    if (consumed.count !== 1) {
      throw new OauthException(
        'invalid_grant',
        'Код авторизации уже использован',
      );
    }

    return (
      await this.issueTokens({
        clientId: row.clientId,
        userId: row.userId,
        scopes: row.scopes,
      })
    ).token;
  }

  private async refresh(body: Record<string, unknown>): Promise<TokenResponse> {
    const clientId = text(body.client_id);
    const refreshToken = text(body.refresh_token);

    if (!clientId || !refreshToken) {
      throw new OauthException(
        'invalid_request',
        'Нужны client_id и refresh_token',
      );
    }

    if (body.resource !== undefined) {
      this.assertResource(body.resource);
    }

    const grant = await this.prisma.mcpOAuthGrant.findUnique({
      where: { refreshHash: sha256(refreshToken) },
      include: { client: true, user: true },
    });

    if (!grant || grant.clientId !== clientId) {
      throw new OauthException('invalid_grant', 'Refresh token недействителен');
    }

    if (grant.revokedAt || grant.replacedById) {
      await this.revokeChain(grant.replacedById ?? grant.id);
      throw new OauthException('invalid_grant', 'Refresh token отозван');
    }

    if (
      grant.expiresAt <= new Date() ||
      grant.client.revokedAt ||
      grant.user.status !== UserStatus.ACTIVE ||
      grant.resource !== this.resource()
    ) {
      throw new OauthException('invalid_grant', 'Refresh token недействителен');
    }

    const requested = text(body.scope);
    const scopes = requested
      ? this.narrowScopes(grant.scopes, requested)
      : grant.scopes;
    const issued = await this.issueTokens({
      clientId: grant.clientId,
      userId: grant.userId,
      scopes,
    });
    const rotated = await this.prisma.mcpOAuthGrant.updateMany({
      where: { id: grant.id, revokedAt: null, replacedById: null },
      data: { revokedAt: new Date(), replacedById: issued.grantId },
    });

    if (rotated.count !== 1) {
      await this.revokeChain(issued.grantId);
      throw new OauthException(
        'invalid_grant',
        'Refresh token уже использован',
      );
    }

    await this.prisma.mcpAccessToken.updateMany({
      where: { grantId: grant.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return issued.token;
  }

  private async issueTokens(input: {
    clientId: string;
    userId: number;
    scopes: string;
  }): Promise<{ token: TokenResponse; grantId: string }> {
    const access = `${ACCESS_TOKEN_PREFIX}${randomToken()}`;
    const refresh = `${REFRESH_TOKEN_PREFIX}${randomToken()}`;
    const now = new Date();
    const accessExpires = new Date(
      now.getTime() +
        this.configService.getOrThrow<number>('mcp.accessTtlSeconds') * 1000,
    );
    const refreshExpires = new Date(
      now.getTime() +
        this.configService.getOrThrow<number>('mcp.refreshTtlSeconds') * 1000,
    );
    const grant = await this.prisma.mcpOAuthGrant.create({
      data: {
        clientId: input.clientId,
        userId: input.userId,
        scopes: input.scopes,
        resource: this.resource(),
        refreshHash: sha256(refresh),
        expiresAt: refreshExpires,
        accessTokens: {
          create: {
            tokenHash: sha256(access),
            clientId: input.clientId,
            userId: input.userId,
            scopes: input.scopes,
            resource: this.resource(),
            expiresAt: accessExpires,
          },
        },
      },
    });

    await this.prisma.mcpAccessToken.deleteMany({
      where: { expiresAt: { lt: now } },
    });

    return {
      grantId: grant.id,
      token: {
        access_token: access,
        token_type: 'Bearer',
        expires_in: this.configService.getOrThrow<number>(
          'mcp.accessTtlSeconds',
        ),
        refresh_token: refresh,
        scope: input.scopes,
      },
    };
  }

  private async revokeChain(startId: string): Promise<void> {
    const now = new Date();
    const seen = new Set<string>();
    let current: string | null = startId;

    while (current && !seen.has(current)) {
      seen.add(current);
      const row: { id: string; replacedById: string | null } | null =
        await this.prisma.mcpOAuthGrant.findUnique({
          where: { id: current },
          select: { id: true, replacedById: true },
        });

      if (!row) {
        return;
      }

      await this.prisma.mcpOAuthGrant.updateMany({
        where: { id: row.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await this.prisma.mcpAccessToken.updateMany({
        where: { grantId: row.id, revokedAt: null },
        data: { revokedAt: now },
      });
      current = row.replacedById;
    }
  }

  private async requireOpenRequest(requestId: string, userId: number) {
    if (!isUUID(requestId)) {
      throw new NotFoundException('Запрос не найден');
    }

    const stored = await this.prisma.mcpAuthorizationRequest.findUnique({
      where: { id: requestId },
    });

    if (!stored || stored.consumedAt) {
      throw new NotFoundException('Запрос не найден');
    }

    if (stored.expiresAt <= new Date()) {
      throw new BadRequestException('Срок OAuth-запроса истёк');
    }

    if (stored.userId !== null && stored.userId !== userId) {
      throw new NotFoundException('Запрос не найден');
    }

    this.assertStoredRequest(stored);

    if (stored.userId === null) {
      const bound = await this.prisma.mcpAuthorizationRequest.updateMany({
        where: {
          id: stored.id,
          userId: null,
          consumedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { userId },
      });

      if (bound.count !== 1) {
        const current = await this.prisma.mcpAuthorizationRequest.findUnique({
          where: { id: stored.id },
        });

        if (!current || current.userId !== userId || current.consumedAt) {
          throw new NotFoundException('Запрос не найден');
        }
      }
    }

    return stored;
  }

  private async consumeRequest(requestId: string, userId: number) {
    const stored = await this.requireOpenRequest(requestId, userId);
    const consumed = await this.prisma.mcpAuthorizationRequest.updateMany({
      where: {
        id: stored.id,
        userId,
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { consumedAt: new Date() },
    });

    if (consumed.count !== 1) {
      throw new BadRequestException('Запрос уже обработан');
    }

    return stored;
  }

  private toAuthorizeRequest(stored: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: string;
    state: string | null;
    resource: string;
  }): AuthorizeRequest {
    return {
      clientId: stored.clientId,
      redirectUri: stored.redirectUri,
      codeChallenge: stored.codeChallenge,
      scopes: stored.scopes.split(' ').filter(Boolean) as McpScope[],
      ...(stored.state ? { state: stored.state } : {}),
      resource: stored.resource,
    };
  }

  private assertStoredRequest(stored: {
    codeChallenge: string;
    scopes: string;
    resource: string;
  }): void {
    if (!CHALLENGE_PATTERN.test(stored.codeChallenge)) {
      throw new BadRequestException('PKCE запроса недействителен');
    }

    if (!parseScopes(stored.scopes) || stored.scopes.trim().length === 0) {
      throw new BadRequestException('Разрешения запроса недействительны');
    }

    if (stored.resource !== this.resource()) {
      throw new BadRequestException('resource не совпадает с MCP сервером');
    }
  }

  private async parseAuthorize(
    query: Record<string, unknown>,
  ): Promise<AuthorizeRequest> {
    const responseType = text(query.response_type);
    const clientId = text(query.client_id);
    const redirectUri = text(query.redirect_uri);
    const challenge = text(query.code_challenge);
    const method = text(query.code_challenge_method) ?? 'S256';
    const state = text(query.state);
    const scopeText = text(query.scope);

    if (!clientId || !isUUID(clientId) || !redirectUri) {
      throw new OauthException(
        'invalid_request',
        'Нужны client_id и redirect_uri',
      );
    }

    const client = await this.prisma.mcpOAuthClient.findUnique({
      where: { id: clientId },
    });

    if (
      !client ||
      client.revokedAt ||
      !client.redirectUris.includes(redirectUri)
    ) {
      throw new OauthException(
        'invalid_request',
        'Неизвестный клиент или redirect_uri',
      );
    }

    const fail = (error: string, description: string): never => {
      throw new OauthException(
        error,
        description,
        400,
        redirectWith(redirectUri, {
          error,
          error_description: description,
          ...(state ? { state } : {}),
        }),
      );
    };

    if (responseType !== 'code') {
      fail(
        'unsupported_response_type',
        'Поддерживается только response_type=code',
      );
    }

    if (method !== 'S256' || !challenge || !CHALLENGE_PATTERN.test(challenge)) {
      throw new OauthException(
        'invalid_request',
        'Нужен code_challenge_method=S256',
        400,
        redirectWith(redirectUri, {
          error: 'invalid_request',
          error_description: 'Нужен code_challenge_method=S256',
          ...(state ? { state } : {}),
        }),
      );
    }

    if (state && state.length > 1024) {
      fail('invalid_request', 'Слишком длинный state');
    }

    try {
      this.assertResource(query.resource);
    } catch (error) {
      if (error instanceof OauthException) {
        const body = error.getResponse();
        const description =
          body && typeof body === 'object' && 'error_description' in body
            ? String((body as { error_description: unknown }).error_description)
            : 'resource не совпадает с MCP сервером';

        fail('invalid_target', description);
      }

      throw error;
    }

    const scopes = parseScopes(scopeText) ?? [];

    if (!parseScopes(scopeText)) {
      fail('invalid_scope', 'Запрошены неизвестные разрешения');
    }

    if (scopes.length === 0) {
      fail('invalid_scope', 'Нужно запросить хотя бы одно разрешение');
    }

    return {
      clientId,
      redirectUri,
      codeChallenge: challenge,
      scopes,
      ...(state ? { state } : {}),
      resource: this.resource(),
    };
  }

  private async requireClient(clientId: string, redirectUri: string) {
    const client = await this.prisma.mcpOAuthClient.findUnique({
      where: { id: clientId },
    });

    if (
      !client ||
      client.revokedAt ||
      !client.redirectUris.includes(redirectUri)
    ) {
      throw new OauthException(
        'invalid_request',
        'Неизвестный клиент или redirect_uri',
      );
    }

    return client;
  }

  private assertResource(value: unknown): string {
    const expected = this.resource();
    const raw = text(value);

    if (!raw) {
      throw new OauthException(
        'invalid_target',
        'Параметр resource обязателен',
      );
    }

    let url: URL;

    try {
      url = new URL(raw);
    } catch {
      throw new OauthException('invalid_target', 'Некорректный resource');
    }

    if (url.search || url.hash || url.username || url.password) {
      throw new OauthException('invalid_target', 'Некорректный resource');
    }

    const actual = `${url.origin}${url.pathname.replace(/\/$/, '')}`;

    if (actual !== expected) {
      throw new OauthException(
        'invalid_target',
        'resource не совпадает с MCP сервером',
      );
    }

    return expected;
  }

  private narrowScopes(granted: string, requested: string): string {
    const allowed = new Set(granted.split(' '));
    const next = requested.split(' ').filter(Boolean);

    if (next.some((scope) => !allowed.has(scope))) {
      throw new OauthException(
        'invalid_scope',
        'Нельзя расширить разрешения refresh token',
      );
    }

    return [...new Set(next)].join(' ');
  }

  private resource(): string {
    return this.configService.getOrThrow<string>('mcp.resource');
  }

  private errorRedirect(
    request: AuthorizeRequest,
    error: string,
    description: string,
  ): string {
    return redirectWith(request.redirectUri, {
      error,
      error_description: description,
      ...(request.state ? { state: request.state } : {}),
    });
  }
}

function parseScopes(value: string | undefined): McpScope[] | null {
  if (!value) {
    return [];
  }

  const scopes = [...new Set(value.split(' ').filter(Boolean))];
  const known = new Set<string>(MCP_SCOPES);

  if (scopes.some((scope) => !known.has(scope))) {
    return null;
  }

  return scopes as McpScope[];
}

export function isAllowedRedirectUri(value: string): boolean {
  if (value.length === 0 || value.length > 2000 || value.includes('#')) {
    return false;
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.username || url.password) {
    return false;
  }

  const scheme = url.protocol.slice(0, -1).toLowerCase();

  if (BLOCKED_SCHEMES.has(scheme)) {
    return false;
  }

  if (scheme === 'https') {
    return url.hostname.length > 0;
  }

  if (scheme === 'http') {
    return (
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '::1'
    );
  }

  return /^[a-z][a-z0-9+.-]*$/.test(scheme) && url.hostname.length > 0;
}

function redirectWith(uri: string, params: Record<string, string>): string {
  const url = new URL(uri);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  return url.toString();
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();

    return trimmed.length === 0 ? undefined : trimmed;
  }

  if (Array.isArray(value) && typeof value[0] === 'string') {
    return text(value[0]);
  }

  return undefined;
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string') {
    return value
      .split(' ')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is string => typeof item === 'string');
}

function clipName(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();

  return (cleaned.length === 0 ? 'AI-клиент' : cleaned).slice(0, 120);
}

class AttemptWindow {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter(
      (time) => now - time < this.windowMs,
    );

    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }

    recent.push(now);
    this.hits.set(key, recent);

    if (this.hits.size > 10_000) {
      this.hits.clear();
    }

    return true;
  }
}
