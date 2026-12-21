import { registerAs } from '@nestjs/config';

/**
 * Публичный адрес берётся из APP_URL: тот же origin, что у сайта.
 * MCP слушает `/mcp` без global prefix, authorization server — на этом же origin.
 */
export const mcpConfig = registerAs('mcp', () => {
  const raw = process.env.APP_URL?.trim();

  if (!raw) {
    throw new Error('Не задано значение APP_URL');
  }

  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    throw new Error('Некорректный URL в APP_URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('APP_URL должен использовать протокол http: или https:');
  }

  const origin = url.origin;

  return {
    origin,
    issuer: origin,
    resource: `${origin}/mcp`,
    accessTtlSeconds: 15 * 60,
    refreshTtlSeconds: 14 * 24 * 60 * 60,
    codeTtlSeconds: 5 * 60,
    confirmationTtlSeconds: 10 * 60,
    mediaLinkTtlSeconds: 10 * 60,
    browserTtlSeconds: 30 * 60,
    authorizeRequestTtlSeconds: 10 * 60,
  };
});
