import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { YANDEX_INFO_URL, YANDEX_TOKEN_URL } from './yandex.constants.js';

const REQUEST_TIMEOUT_MS = 10_000;

export interface YandexTokenResponse {
  accessToken: string;
}

export interface YandexProfile {
  id: string;
  email: string | null;
  name: string;
  clientId: string | null;
}

export class YandexOauthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YandexOauthError';
  }
}

@Injectable()
export class YandexOauthClient {
  private readonly logger = new Logger(YandexOauthClient.name);
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;

  constructor(configService: ConfigService) {
    this.clientId = configService.getOrThrow<string>('yandex.clientId');
    this.clientSecret = configService.getOrThrow<string>('yandex.clientSecret');
    this.redirectUri = configService.getOrThrow<string>('yandex.redirectUri');
  }

  async exchangeCode(
    code: string,
    codeVerifier: string,
  ): Promise<YandexTokenResponse> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      code_verifier: codeVerifier,
    });

    const payload = await this.requestJson(YANDEX_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });

    const accessToken =
      payload && typeof payload === 'object' && 'access_token' in payload
        ? payload.access_token
        : null;

    if (typeof accessToken !== 'string' || accessToken.length === 0) {
      throw new YandexOauthError('Яндекс не вернул токен');
    }

    return { accessToken };
  }

  async getProfile(accessToken: string): Promise<YandexProfile> {
    const url = new URL(YANDEX_INFO_URL);
    url.searchParams.set('format', 'json');

    const payload = await this.requestJson(url, {
      method: 'GET',
      headers: { authorization: `OAuth ${accessToken}` },
    });

    return parseYandexProfile(payload);
  }

  private async requestJson(
    url: string | URL,
    init: RequestInit,
  ): Promise<unknown> {
    let response: Response;

    try {
      response = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'неизвестная ошибка';
      this.logger.warn(`Запрос к Яндекс OAuth не выполнен: ${reason}`);
      throw new YandexOauthError('Яндекс OAuth недоступен');
    }

    let payload: unknown = null;

    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      this.logger.warn(`Яндекс OAuth ответил статусом ${response.status}`);
      throw new YandexOauthError('Яндекс OAuth отклонил запрос');
    }

    return payload;
  }
}

export function parseYandexProfile(payload: unknown): YandexProfile {
  if (!payload || typeof payload !== 'object') {
    throw new YandexOauthError('Некорректный профиль Яндекса');
  }

  const data = payload as Record<string, unknown>;
  const id = stringifyId(data.id);

  if (!id) {
    throw new YandexOauthError('В профиле Яндекса нет идентификатора');
  }

  return {
    id,
    email: readEmail(data),
    name: readName(data),
    clientId: typeof data.client_id === 'string' ? data.client_id : null,
  };
}

function stringifyId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  return null;
}

function readEmail(data: Record<string, unknown>): string | null {
  if (typeof data.default_email === 'string' && data.default_email.trim()) {
    return data.default_email.trim().toLowerCase();
  }

  if (Array.isArray(data.emails)) {
    const first = data.emails.find(
      (item) => typeof item === 'string' && item.trim(),
    );

    if (typeof first === 'string') {
      return first.trim().toLowerCase();
    }
  }

  return null;
}

function readName(data: Record<string, unknown>): string {
  const candidates = [data.display_name, data.real_name, data.login];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 100);
    }
  }

  return 'Пользователь';
}
