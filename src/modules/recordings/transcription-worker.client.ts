import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const MAX_SEGMENTS = 20_000;
const MAX_TEXT = 20_000;
const MAX_WORDS = 4_000;
const MAX_MS = 24 * 60 * 60 * 1000;

export interface TranscriptWordDraft {
  text: string;
  startTime: number;
  endTime: number;
}

export interface TranscriptSegmentDraft {
  startTime: number;
  endTime: number;
  text: string;
  words: TranscriptWordDraft[] | null;
}

export interface WorkerTranscript {
  segments: TranscriptSegmentDraft[];
  durationMs: number;
  processingMs: number;
  speech: boolean;
}

export class TranscriptionWorkerError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'TranscriptionWorkerError';
  }
}

@Injectable()
export class TranscriptionWorkerClient {
  private readonly logger = new Logger(TranscriptionWorkerClient.name);
  private readonly workerUrl: string;
  private readonly workerToken: string;
  private readonly timeoutMs: number;

  constructor(configService: ConfigService) {
    this.workerUrl = configService.getOrThrow<string>(
      'transcription.workerUrl',
    );
    this.workerToken = configService.getOrThrow<string>(
      'transcription.workerToken',
    );
    this.timeoutMs = configService.getOrThrow<number>(
      'transcription.timeoutMs',
    );

    if (!this.workerToken && !process.env.VITEST) {
      this.logger.warn(
        'TRANSCRIPTION_WORKER_TOKEN пуст: запросы к worker идут без секрета',
      );
    }
  }

  async transcribe(storageKey: string): Promise<WorkerTranscript> {
    let response: Response;

    try {
      response = await fetch(`${this.workerUrl}/transcribe`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(this.workerToken
            ? { authorization: `Bearer ${this.workerToken}` }
            : {}),
        },
        body: JSON.stringify({ path: storageKey }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Worker недоступен для ${storageKey}: ${message}`);
      throw new TranscriptionWorkerError(
        'Сервис распознавания недоступен',
        true,
      );
    }

    const body = await readBody(response);

    if (!response.ok) {
      this.logger.warn(
        `Worker ответил ${response.status} на ${storageKey}: ${detailOf(body)}`,
      );
      throw errorForStatus(response.status, detailOf(body));
    }

    return parseWorkerTranscript(body);
  }
}

export function parseWorkerTranscript(body: unknown): WorkerTranscript {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new TranscriptionWorkerError(
      'Сервис распознавания вернул неожиданный ответ',
      true,
    );
  }

  const record = body as Record<string, unknown>;

  if (!Array.isArray(record.segments)) {
    throw new TranscriptionWorkerError(
      'Сервис распознавания вернул неожиданный ответ',
      true,
    );
  }

  if (record.segments.length > MAX_SEGMENTS) {
    throw new TranscriptionWorkerError('Слишком много сегментов', false);
  }

  const segments: TranscriptSegmentDraft[] = [];

  for (const item of record.segments) {
    const segment = parseSegment(item);

    if (segment) {
      segments.push(segment);
    }
  }

  return {
    segments,
    durationMs: numberOrZero(record.durationMs),
    processingMs: numberOrZero(record.processingMs),
    speech: segments.length > 0,
  };
}

export function errorForStatus(
  status: number,
  detail: string,
): TranscriptionWorkerError {
  if (status === 429 || status === 503 || status >= 500) {
    return new TranscriptionWorkerError(
      'Сервис распознавания занят или недоступен',
      true,
      status,
    );
  }

  if (status === 404) {
    return new TranscriptionWorkerError('Аудиофайл не найден', true, status);
  }

  return new TranscriptionWorkerError(
    publicMessage(detail, status),
    false,
    status,
  );
}

function parseSegment(item: unknown): TranscriptSegmentDraft | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return null;
  }

  const record = item as Record<string, unknown>;
  const text = cleanText(record.text);
  const startTime = millis(record.startTime);
  const endTime = millis(record.endTime);

  if (!text || startTime === null || endTime === null || endTime < startTime) {
    return null;
  }

  return {
    startTime,
    endTime,
    text,
    words: parseWords(record.words),
  };
}

function parseWords(value: unknown): TranscriptWordDraft[] | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (!Array.isArray(value)) {
    return null;
  }

  const words: TranscriptWordDraft[] = [];

  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }

    const record = item as Record<string, unknown>;
    const text = cleanText(record.text);
    const startTime = millis(record.startTime);
    const endTime = millis(record.endTime);

    if (
      !text ||
      startTime === null ||
      endTime === null ||
      endTime < startTime
    ) {
      continue;
    }

    words.push({ text, startTime, endTime });

    if (words.length >= MAX_WORDS) {
      break;
    }
  }

  return words;
}

function millis(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return null;
  }

  if (value < 0 || value > MAX_MS) {
    return null;
  }

  return value;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : 0;
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .replace(/\u0000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

function publicMessage(detail: string, status: number): string {
  const cleaned = detail.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();

  if (!cleaned || cleaned.length > 200 || /[/\\]/.test(cleaned)) {
    if (status === 413) {
      return 'Аудиодорожка слишком длинная';
    }

    if (status === 422) {
      return 'Не удалось прочитать аудиодорожку';
    }

    return 'Не удалось распознать аудиодорожку';
  }

  return cleaned;
}

function detailOf(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return '';
  }

  const detail = (body as { detail?: unknown }).detail;

  return typeof detail === 'string' ? detail : '';
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
