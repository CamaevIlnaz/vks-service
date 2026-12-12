import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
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

export type EgressFileInspection =
  | { kind: 'missing' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'ready'; storageKey: string; fileSize: number | null };

export type AudioFileInspection =
  | { kind: 'missing' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'ready'; fileSize: bigint };

const AUDIO_KEY = new RegExp(
  `^${UUID_PATTERN.source.slice(1, -1)}/audio/${UUID_PATTERN.source.slice(1, -1)}-[A-Za-z0-9_]{1,64}\\.ogg$`,
  'i',
);

const FILE_SIZE_LIMIT = 2_147_483_647;

/**
 * Файлы записей на диске сервера, вне каталогов `uploads` и `public`.
 * RecordingsService зависит только от этих методов: локальный диск можно
 * заменить на S3 или MinIO, не меняя правила доступа и статусы.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly root: string;
  private readonly egressRoot: string;
  private readonly roots: string[];
  private readonly maxBytes: number;

  constructor(configService: ConfigService) {
    this.root = configService.getOrThrow<string>('recordings.dir');
    this.egressRoot = configService.getOrThrow<string>('recordings.egressDir');
    this.roots = [...new Set([this.root, this.egressRoot])];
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
    const filePath = await this.locate(storageKey);
    const info = await lstat(filePath);

    if (!info.isFile()) {
      throw new NotFoundException('Файл записи не найден');
    }

    return { fileSize: info.size };
  }

  async open(
    storageKey: string,
    start: number,
    end: number,
  ): Promise<Readable> {
    return createReadStream(await this.locate(storageKey), { start, end });
  }

  /**
   * Проверяет MP4, который Egress должен был положить как `{id}.mp4`.
   * Путь из webhook не используется: читается только файл в каталоге Egress.
   */
  async inspectEgressMp4(recordingId: string): Promise<EgressFileInspection> {
    if (!UUID_PATTERN.test(recordingId)) {
      return { kind: 'missing' };
    }

    const storageKey = `${recordingId}.mp4`;
    const filePath = path.resolve(this.egressRoot, storageKey);

    if (!this.inside(this.egressRoot, filePath)) {
      return { kind: 'invalid', reason: 'Файл записи не найден' };
    }

    let info;

    try {
      info = await lstat(filePath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return { kind: 'missing' };
      }

      throw error;
    }

    if (!info.isFile() || info.size < 8) {
      return {
        kind: 'invalid',
        reason: 'Файл записи пуст или повреждён',
      };
    }

    const header = await readHeader(filePath);

    if (detectRecordingMime(header) !== 'video/mp4') {
      return { kind: 'invalid', reason: 'Содержимое файла не является MP4' };
    }

    return {
      kind: 'ready',
      storageKey,
      fileSize: info.size <= FILE_SIZE_LIMIT ? Number(info.size) : null,
    };
  }

  /** Проверяет OGG микрофона по ключу, который сервер сам собрал. Чужой путь не принимает. */
  async inspectAudioOgg(storageKey: string): Promise<AudioFileInspection> {
    if (!AUDIO_KEY.test(storageKey)) {
      return { kind: 'invalid', reason: 'Файл аудиодорожки не найден' };
    }

    const filePath = path.resolve(this.egressRoot, storageKey);

    if (!this.inside(this.egressRoot, filePath)) {
      return { kind: 'invalid', reason: 'Файл аудиодорожки не найден' };
    }

    let info;

    try {
      info = await lstat(filePath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return { kind: 'missing' };
      }

      throw error;
    }

    if (!info.isFile() || info.size < 4) {
      return {
        kind: 'invalid',
        reason: 'Файл аудиодорожки пуст или повреждён',
      };
    }

    const header = await readHeader(filePath);

    if (header.subarray(0, 4).toString('ascii') !== 'OggS') {
      return { kind: 'invalid', reason: 'Содержимое файла не является OGG' };
    }

    return { kind: 'ready', fileSize: BigInt(info.size) };
  }

  /**
   * Относительный ключ, который можно отдать worker.
   * Абсолютный путь и ключ вне шаблона OGG сюда не проходят.
   */
  acceptedAudioKey(storageKey: string): string | null {
    if (
      !storageKey ||
      storageKey.includes('\\') ||
      storageKey.includes('\0') ||
      !AUDIO_KEY.test(storageKey)
    ) {
      return null;
    }

    const filePath = path.resolve(this.egressRoot, storageKey);

    if (!this.inside(this.egressRoot, filePath)) {
      return null;
    }

    return storageKey;
  }

  /** Удаляет готовый файл и незавершённый кусок этой записи. Чужие ключи не принимает. */
  async remove(recordingId: string): Promise<void> {
    if (!UUID_PATTERN.test(recordingId)) {
      return;
    }

    const names = ['part', 'webm', 'mp4'].map(
      (extension) => `${recordingId}.${extension}`,
    );

    for (const root of this.roots) {
      for (const name of names) {
        await this.removeOwned(root, name, recordingId);
      }

      await this.removeAudioDir(root, recordingId);
    }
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

  private async locate(storageKey: string): Promise<string> {
    if (!FILE_NAME.test(storageKey)) {
      throw new NotFoundException('Файл записи не найден');
    }

    for (const root of this.roots) {
      const filePath = path.resolve(root, storageKey);

      if (!this.inside(root, filePath)) {
        continue;
      }

      try {
        const info = await lstat(filePath);

        if (info.isFile()) {
          return filePath;
        }
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          throw error;
        }
      }
    }

    throw new NotFoundException('Файл записи не найден');
  }

  private inside(root: string, filePath: string): boolean {
    const relative = path.relative(root, filePath);

    return (
      relative !== '' &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative)
    );
  }

  private async removeAudioDir(
    root: string,
    recordingId: string,
  ): Promise<void> {
    const directory = path.resolve(root, recordingId, 'audio');

    if (!this.inside(root, directory)) {
      return;
    }

    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      if (errorCode(error) === 'EACCES' || errorCode(error) === 'ENOENT') {
        if (errorCode(error) === 'EACCES') {
          this.logger.warn(
            `Нет прав удалить аудио записи ${recordingId}: каталог доступен только для чтения`,
          );
        }
        return;
      }

      throw error;
    }
  }

  private async removeOwned(
    root: string,
    name: string,
    recordingId: string,
  ): Promise<void> {
    const filePath = path.resolve(root, name);

    if (!this.inside(root, filePath)) {
      return;
    }

    try {
      await removeFile(filePath);
    } catch (error) {
      if (errorCode(error) === 'EACCES') {
        this.logger.warn(
          `Нет прав удалить файл записи ${recordingId}: каталог доступен только для чтения`,
        );
        return;
      }

      throw error;
    }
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

async function readHeader(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, 'r');

  try {
    const header = Buffer.alloc(RECORDING_HEADER_BYTES);
    const { bytesRead } = await handle.read(
      header,
      0,
      RECORDING_HEADER_BYTES,
      0,
    );

    return header.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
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
