import { BadRequestException } from '@nestjs/common';
import {
  RECORDING_HEADER_BYTES,
  type RecordingMimeType,
  isRecordingMime,
} from './recording.constants.js';

export class RecordingFileRejectedError extends Error {
  constructor(
    message: string,
    readonly reason: 'bad_request' | 'too_large' | 'aborted',
  ) {
    super(message);
    this.name = 'RecordingFileRejectedError';
  }
}

export type ByteRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

export function oneHeader(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function parseContentLength(
  value: string | undefined,
): number | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }

  if (!/^\d+$/.test(value.trim())) {
    throw new BadRequestException('Некорректный Content-Length');
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed)) {
    throw new BadRequestException('Некорректный Content-Length');
  }

  return parsed;
}

/** Медиатип без параметров: `video/webm;codecs=vp8` → `video/webm`. */
export function parseRecordingMime(
  contentType: string | undefined,
): RecordingMimeType | null {
  const media = contentType?.split(';')[0]?.trim().toLowerCase();

  return media && isRecordingMime(media) ? media : null;
}

/**
 * Сигнатура контейнера, без разбора дорожек.
 * WebM начинается с EBML, MP4 содержит атом `ftyp` в начале файла.
 */
export function detectRecordingMime(header: Buffer): RecordingMimeType | null {
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return 'video/webm';
  }

  const slice = header.subarray(
    0,
    Math.min(header.length, RECORDING_HEADER_BYTES),
  );
  const ftypAt = slice.indexOf('ftyp');

  if (ftypAt >= 0 && ftypAt <= 16) {
    return 'video/mp4';
  }

  return null;
}

/**
 * Один диапазон `bytes=`. Несколько диапазонов в одном заголовке не поддерживаются.
 * `end` включительный, как в заголовке Content-Range.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange {
  if (header === undefined || header.trim() === '') {
    return { kind: 'full' };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());

  if (!match || size <= 0) {
    return { kind: 'unsatisfiable' };
  }

  const [, startText, endText] = match;

  if (startText === '' && endText === '') {
    return { kind: 'unsatisfiable' };
  }

  if (startText === '') {
    const suffix = Number(endText);

    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: 'unsatisfiable' };
    }

    return {
      kind: 'partial',
      start: size > suffix ? size - suffix : 0,
      end: size - 1,
    };
  }

  const start = Number(startText);

  if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
    return { kind: 'unsatisfiable' };
  }

  const end = endText === '' ? size - 1 : Number(endText);

  if (!Number.isSafeInteger(end) || end < start) {
    return { kind: 'unsatisfiable' };
  }

  return { kind: 'partial', start, end: Math.min(end, size - 1) };
}

/** Имя для Content-Disposition. На путь в хранилище не влияет. */
export function contentDisposition(
  kind: 'inline' | 'attachment',
  title: string,
  extension: string,
): string {
  const cleaned = title.replace(/[\u0000-\u001F\u007F"]/g, '').trim();
  const ascii =
    cleaned
      .normalize('NFKD')
      .replace(/[^\x20-\x7E]/g, '')
      .trim()
      .slice(0, 80) || 'recording';
  const encoded = encodeURIComponent(`${cleaned || 'recording'}.${extension}`);

  return `${kind}; filename="${ascii}.${extension}"; filename*=UTF-8''${encoded}`;
}
