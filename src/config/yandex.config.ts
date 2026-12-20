import { registerAs } from '@nestjs/config';

function required(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Не задано значение ${name}`);
  }

  return value;
}

function requiredHttpUrl(name: string): string {
  const value = required(name);
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error(`Некорректный URL в ${name}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} должен использовать протокол http: или https:`);
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      `${name} не должен содержать логин, параметры запроса или якорь`,
    );
  }

  return url.toString();
}

export const yandexConfig = registerAs('yandex', () => ({
  clientId: required('YANDEX_CLIENT_ID'),
  clientSecret: required('YANDEX_CLIENT_SECRET'),
  redirectUri: requiredHttpUrl('YANDEX_REDIRECT_URI'),
}));
