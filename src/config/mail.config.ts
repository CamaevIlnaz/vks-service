import { registerAs } from '@nestjs/config';

function required(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Не задано значение ${name}`);
  }

  return value;
}

function requiredEmail(name: string): string {
  const value = required(name);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new Error(`${name} должен быть адресом электронной почты`);
  }

  return value;
}

function requiredPort(name: string): number {
  const raw = required(name);
  const port = Number(raw);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Некорректное значение ${name}: ${raw}`);
  }

  return port;
}

/** Адрес сайта со страницей сброса пароля. Путь сохраняется, хвостовой слэш убирается. */
function requiredAppUrl(): string {
  const value = required('APP_URL');
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error('Некорректный URL в APP_URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('APP_URL должен использовать протокол http: или https:');
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      'APP_URL не должен содержать логин, параметры запроса или якорь',
    );
  }

  return url.toString().replace(/\/$/, '');
}

export const mailConfig = registerAs('mail', () => {
  if (process.env.MAIL_ENABLED?.trim().toLowerCase() === 'false') {
    return { enabled: false, appUrl: requiredAppUrl() };
  }

  const host = required('SMTP_HOST').toLowerCase();

  if (
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      host,
    )
  ) {
    throw new Error(`Некорректное значение SMTP_HOST: ${host}`);
  }

  const port = requiredPort('SMTP_PORT');

  if (port !== 465 && port !== 587) {
    throw new Error('SMTP_PORT должен быть 465 (SSL) или 587 (STARTTLS)');
  }

  const user = requiredEmail('SMTP_USER');
  const from = requiredEmail('MAIL_FROM');

  if (user.toLowerCase() !== from.toLowerCase()) {
    throw new Error(
      'MAIL_FROM должен совпадать с SMTP_USER: письмо уходит только от ящика, под которым выполнена авторизация',
    );
  }

  return {
    enabled: true,
    host,
    port,
    user,
    password: required('SMTP_PASSWORD'),
    from: user,
    appUrl: requiredAppUrl(),
  };
});
