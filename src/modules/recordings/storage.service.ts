import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  RECORDING_EXTENSION,
  RECORDING_HEADER_BYTES,
  UUID_PATTERN,
  formatByteLimit,
  type RecordingMimeType,
} from './recording.constants.js';
import {
  RecordingFileRejectedError,
  detectRecordingMime,
} from './recording-file.js';

const FILE_NAME = new RegExp(
  `^${UUID_PATTERN.source.slice(1, -1)}\\.(?:webm|mp4|part)$`,
  'i',
);

export interface SavedRecordingFile {
  storageKey: string;
  fileSize: number;
  mimeType: RecordingMimeType;
}

/**
 * Файлы записей на диске сервера, вне каталогов `uploads` и `public`.
 * RecordingsService зависит только от этих методов: локальный диск можно
 * заменить на S3 или MinIO, не меняя правила доступа и статусы.
 */
@Injectable()
export class StorageService {
  private readonly root: string;
  private readonly maxBytes: number;

  constructor(configService: ConfigService) {
    this.root = configService.getOrThrow<string>('recordings.dir');
    this.maxBytes = configService.getOrThrow<number>('recordings.maxBytes');
  }

  async save(input: {
    recordingId: string;
    source: Readable;
    mimeType: RecordingMimeType;
    expectedSize?: number;
  }): Promise<SavedRecordingFile> {
    this.assertId(input.recordingId);
    await mkdir(this.root, { recursive: true });
    await this.remove(input.recordingId);

    const tempPath = path.join(this.root, `${input.recordingId}.part`);
    const budget = new ByteBudget(this.maxBytes);

    try {
      await pipeline(
        input.source,
        budget,
        createWriteStream(tempPath, { flags: 'wx' }),
      );
      this.assertFile(budget, input.mimeType, input.expectedSize);
      const storageKey = `${input.recordingId}.${RECORDING_EXTENSION[input.mimeType]}`;
      await renameFile(tempPath, path.join(this.root, storageKey));

      return {
        storageKey,
        fileSize: budget.fileSize,
        mimeType: input.mimeType,
      };
    } catch (error) {
      await removeFile(tempPath);
      throw mapSaveError(error);
    }
  }

  async stat(storageKey: string): Promise<{ fileSize: number }> {
    const filePath = this.resolve(storageKey);

    try {
      const info = await lstat(filePath);

      if (!info.isFile()) {
        throw new NotFoundException('Файл записи не найден');
      }

      return { fileSize: info.size };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }

      if (errorCode(error) === 'ENOENT') {
        throw new NotFoundException('Файл записи не найден');
      }

      throw error;
    }
  }

  open(storageKey: string, start: number, end: number): Readable {
    return createReadStream(this.resolve(storageKey), { start, end });
  }

  /** Удаляет готовый файл и незавершённый кусок этой записи. Чужие ключи не принимает. */
  async remove(recordingId: string): Promise<void> {
    if (!UUID_PATTERN.test(recordingId)) {
      return;
    }

    await Promise.all(
      ['part', 'webm', 'mp4'].map((extension) =>
        removeFile(path.join(this.root, `${recordingId}.${extension}`)),
      ),
    );
  }

  /** Стирает `.part`, которые остались после падения процесса. */
  async removeStaleParts(olderThanMs: number): Promise<void> {
    let entries;

    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return;
      }

      throw error;
    }

    const now = Date.now();

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.part')) {
        continue;
      }

      if (!FILE_NAME.test(entry.name)) {
        continue;
      }

      const filePath = path.join(this.root, entry.name);
      const info = await lstat(filePath);

      if (!info.isFile() || now - info.mtimeMs < olderThanMs) {
        continue;
      }

      await removeFile(filePath);
    }
  }

  private resolve(storageKey: string): string {
    if (!FILE_NAME.test(storageKey)) {
      throw new NotFoundException('Файл записи не найден');
    }

    const filePath = path.resolve(this.root, storageKey);
    const relative = path.relative(this.root, filePath);

    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new NotFoundException('Файл записи не найден');
    }

    return filePath;
  }

  private assertId(recordingId: string): void {
    if (!UUID_PATTERN.test(recordingId)) {
      throw new NotFoundException('Запись не найдена');
    }
  }

  private assertFile(
    budget: ByteBudget,
    mimeType: RecordingMimeType,
    expectedSize: number | undefined,
  ): void {
    if (expectedSize !== undefined && budget.fileSize !== expectedSize) {
      throw new RecordingFileRejectedError('Загрузка прервана', 'aborted');
    }

    if (budget.fileSize < 8) {
      throw new RecordingFileRejectedError(
        budget.fileSize === 0
          ? 'Файл пуст'
          : 'Содержимое файла не соответствует формату video/webm или video/mp4',
        'bad_request',
      );
    }

    if (detectRecordingMime(budget.header) !== mimeType) {
      throw new RecordingFileRejectedError(
        'Содержимое файла не соответствует формату video/webm или video/mp4',
        'bad_request',
      );
    }
  }
}

class ByteBudget extends Transform {
  fileSize = 0;
  header: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes: number) {
    super();
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    if (this.fileSize + buffer.length > this.maxBytes) {
      callback(
        new RecordingFileRejectedError(
          `Файл больше ${formatByteLimit(this.maxBytes)}`,
          'too_large',
        ),
      );
      return;
    }

    this.fileSize += buffer.length;

    if (this.header.length < RECORDING_HEADER_BYTES) {
      this.header = Buffer.concat([
        this.header,
        buffer.subarray(0, RECORDING_HEADER_BYTES - this.header.length),
      ]);
    }

    callback(null, buffer);
  }
}

function mapSaveError(error: unknown): unknown {
  if (error instanceof RecordingFileRejectedError) {
    return error;
  }

  const code = errorCode(error);

  if (
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_STREAM_DESTROYED'
  ) {
    return new RecordingFileRejectedError('Загрузка прервана', 'aborted');
  }

  return error;
}

async function renameFile(from: string, to: string): Promise<void> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = errorCode(error);

      if (code !== 'EPERM' && code !== 'EBUSY') {
        throw error;
      }

      await delay(40 * (attempt + 1));
    }
  }

  throw lastError;
}

async function removeFile(filePath: string): Promise<void> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(filePath, { force: true });
      return;
    } catch (error) {
      lastError = error;
      const code = errorCode(error);

      if (code === 'ENOENT') {
        return;
      }

      if (code !== 'EBUSY' && code !== 'EPERM') {
        throw error;
      }

      await delay(40 * (attempt + 1));
    }
  }

  throw lastError;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }

  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
