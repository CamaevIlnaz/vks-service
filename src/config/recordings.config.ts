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

export const recordingsConfig = registerAs('recordings', () => {
  const dir = process.env.RECORDINGS_DIR?.trim() || 'storage/recordings';
  const root = path.resolve(process.cwd(), dir);
  const uploads = path.resolve(
    process.cwd(),
    process.env.UPLOADS_DIR?.trim() || 'uploads',
  );
  const publicDir = path.resolve(process.cwd(), 'public');

  if (root === process.cwd()) {
    throw new Error('RECORDINGS_DIR не должен совпадать с корнем проекта');
  }

  if (isInside(uploads, root) || isInside(publicDir, root)) {
    throw new Error(
      'RECORDINGS_DIR не должен находиться в публичной директории uploads или public',
    );
  }

  return {
    dir: root,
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
  };
});
