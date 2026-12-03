const defaults: Record<string, string> = {
  SMTP_HOST: 'smtp.yandex.ru',
  SMTP_PORT: '465',
  SMTP_USER: 'user@yandex.ru',
  SMTP_PASSWORD: 'test-smtp-password',
  MAIL_FROM: 'user@yandex.ru',
  APP_URL: 'http://127.0.0.1:3000',
};

for (const [key, value] of Object.entries(defaults)) {
  if (!process.env[key]?.trim()) {
    process.env[key] = value;
  }
}
