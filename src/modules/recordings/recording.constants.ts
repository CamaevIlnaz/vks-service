export const RECORDING_MIME_TYPES = ['video/webm', 'video/mp4'] as const;

export type RecordingMimeType = (typeof RECORDING_MIME_TYPES)[number];

export const RECORDING_SOURCES = ['CLIENT', 'LIVEKIT_EGRESS'] as const;

export type RecordingSourceName = (typeof RECORDING_SOURCES)[number];

export const RECORDING_SCOPES = ['mine', 'shared', 'all'] as const;

export type RecordingScope = (typeof RECORDING_SCOPES)[number];

export const RECORDING_TITLE_MAX_LENGTH = 200;

/** Сутки: дольше одной конференции клиент длительность не передаёт. */
export const RECORDING_DURATION_MAX_SECONDS = 24 * 60 * 60;

/** Сколько байт заголовка достаточно, чтобы отличить WebM от MP4. */
export const RECORDING_HEADER_BYTES = 32;

export const RECORDING_EXTENSION: Record<RecordingMimeType, 'webm' | 'mp4'> = {
  'video/webm': 'webm',
  'video/mp4': 'mp4',
};

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecordingMime(value: string): value is RecordingMimeType {
  return (RECORDING_MIME_TYPES as readonly string[]).includes(value);
}

export function formatByteLimit(bytes: number): string {
  const gibibyte = 1024 * 1024 * 1024;
  const mebibyte = 1024 * 1024;

  if (bytes % gibibyte === 0) {
    return `${bytes / gibibyte} ГБ`;
  }

  if (bytes % mebibyte === 0) {
    return `${bytes / mebibyte} МБ`;
  }

  if (bytes % 1024 === 0) {
    return `${bytes / 1024} КБ`;
  }

  return `${bytes} байт`;
}
