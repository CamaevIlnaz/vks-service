import { registerAs } from '@nestjs/config';
import path from 'node:path';

const MAX_FILE_SIZE = 2_147_483_647;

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

/** `true`, если `child` совпадает с `parent` или лежит внутри него. */
function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);

  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

function resolvePrivateDir(
  name: string,
  raw: string | undefined,
  fallback: string,
): string {
  const root = path.resolve(process.cwd(), raw?.trim() || fallback);
  const uploads = path.resolve(
    process.cwd(),
    process.env.UPLOADS_DIR?.trim() || 'uploads',
  );
  const publicDir = path.resolve(process.cwd(), 'public');

  if (root === process.cwd()) {
    throw new Error(`${name} не должен совпадать с корнем проекта`);
  }

  if (isInside(uploads, root) || isInside(publicDir, root)) {
    throw new Error(
      `${name} не должен находиться в публичной директории uploads или public`,
    );
  }

  return root;
}

/** Путь MP4 внутри контейнера Egress. Клиент этот путь не передаёт. */
function egressOutputDir(): string {
  const raw = process.env.LIVEKIT_EGRESS_OUTPUT_DIR?.trim() || '/recordings';

  if (
    !raw.startsWith('/') ||
    raw.includes('..') ||
    raw.includes('\\') ||
    raw.includes('\0')
  ) {
    throw new Error(
      'LIVEKIT_EGRESS_OUTPUT_DIR должен быть абсолютным путём внутри контейнера Egress',
    );
  }

  return raw.replace(/\/+$/, '') || '/recordings';
}

export type RecordingQuality = '720p' | '1080p';

/** Качество общего MP4. Пустое значение — 1080p. */
export function parseRecordingQuality(
  raw: string | undefined,
): RecordingQuality {
  const value = (raw ?? '1080p').trim().toLowerCase();

  if (value === '720p' || value === '1080p') {
    return value;
  }

  throw new Error(
    `RECORDING_QUALITY должен быть 720p или 1080p, получено: ${raw}`,
  );
}

export const recordingsConfig = registerAs('recordings', () => {
  const dir = resolvePrivateDir(
    'RECORDINGS_DIR',
    process.env.RECORDINGS_DIR,
    'storage/recordings',
  );

  return {
    dir,
    egressDir: resolvePrivateDir(
      'LIVEKIT_EGRESS_DIR',
      process.env.LIVEKIT_EGRESS_DIR,
      dir,
    ),
    egressOutputDir: egressOutputDir(),
    maxBytes: parsePositiveInt(
      'RECORDING_MAX_BYTES',
      process.env.RECORDING_MAX_BYTES ?? String(1024 * 1024 * 1024),
      MAX_FILE_SIZE,
    ),
    uploadTtlMs:
      parsePositiveInt(
        'RECORDING_UPLOAD_TTL_HOURS',
        process.env.RECORDING_UPLOAD_TTL_HOURS ?? '24',
      ) *
      60 *
      60 *
      1000,
    quality: parseRecordingQuality(process.env.RECORDING_QUALITY),
  };
});
