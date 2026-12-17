const defaults: Record<string, string> = {
  SMTP_HOST: 'smtp.beget.com',
  SMTP_PORT: '465',
  SMTP_USER: 'user@example.com',
  SMTP_PASSWORD: 'test-smtp-password',
  MAIL_FROM: 'user@example.com',
  APP_URL: 'http://127.0.0.1:3000',
};

for (const [key, value] of Object.entries(defaults)) {
  if (!process.env[key]?.trim()) {
    process.env[key] = value;
  }
}
