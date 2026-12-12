import { registerAs } from '@nestjs/config';

function parsePositiveInt(
  name: string,
  raw: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = Number(raw);

  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`Некорректное значение ${name}: ${raw}`);
  }

  return value;
}

function workerUrl(): string {
  const raw =
    process.env.TRANSCRIPTION_WORKER_URL?.trim() || 'http://127.0.0.1:8090';
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Некорректный TRANSCRIPTION_WORKER_URL: ${raw}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('TRANSCRIPTION_WORKER_URL должен быть http или https');
  }

  return url.origin;
}

export const transcriptionConfig = registerAs('transcription', () => {
  const password = process.env.REDIS_PASSWORD?.trim();

  return {
    redis: {
      host: process.env.REDIS_HOST?.trim() || '127.0.0.1',
      port: parsePositiveInt(
        'REDIS_PORT',
        process.env.REDIS_PORT ?? '6379',
        65535,
      ),
      password: password || undefined,
    },
    workerUrl: workerUrl(),
    workerToken: process.env.TRANSCRIPTION_WORKER_TOKEN?.trim() || '',
    timeoutMs: parsePositiveInt(
      'TRANSCRIPTION_TIMEOUT_MS',
      process.env.TRANSCRIPTION_TIMEOUT_MS ?? String(6 * 60 * 60 * 1000),
    ),
    attempts: parsePositiveInt(
      'TRANSCRIPTION_ATTEMPTS',
      process.env.TRANSCRIPTION_ATTEMPTS ?? '5',
      20,
    ),
    backoffMs: parsePositiveInt(
      'TRANSCRIPTION_BACKOFF_MS',
      process.env.TRANSCRIPTION_BACKOFF_MS ?? '10000',
    ),
  };
});
