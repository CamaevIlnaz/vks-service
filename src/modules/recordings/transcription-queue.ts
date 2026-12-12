import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  isActiveJobState,
  type TranscriptionJobPayload,
} from './transcription-job.js';

const REDIS_TIMEOUT_MS = 5_000;

export class TranscriptionQueueUnavailableError extends Error {
  constructor() {
    super('Очередь транскрипции недоступна');
    this.name = 'TranscriptionQueueUnavailableError';
  }
}

/**
 * Кладёт в Redis только id записи. Байты аудио через очередь не ходят:
 * worker читает файл по относительному ключу из общего каталога.
 */
export class RecordingTranscriptionQueue {
  private readonly logger = new Logger(RecordingTranscriptionQueue.name);

  constructor(
    private readonly jobs: Queue<TranscriptionJobPayload> | null,
    private readonly attempts: number,
    private readonly backoffMs: number,
  ) {}

  get connected(): boolean {
    return this.jobs !== null;
  }

  async ensure(
    recordingId: string,
    replace: boolean,
    doneTrackIds: string[],
  ): Promise<void> {
    if (!this.jobs) {
      return;
    }

    const state = await this.call(() => this.state(recordingId));

    if (state && isActiveJobState(state)) {
      return;
    }

    await this.remove(recordingId);
    await this.call(() =>
      this.jobs!.add(
        'transcribe',
        {
          recordingId,
          replace,
          prepared: !replace,
          doneTrackIds: replace ? [] : doneTrackIds,
          failedTrackIds: [],
        },
        {
          jobId: recordingId,
          attempts: this.attempts,
          backoff: { type: 'exponential', delay: this.backoffMs },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 200 },
        },
      ),
    );
  }

  async remove(recordingId: string): Promise<void> {
    if (!this.jobs) {
      return;
    }

    const job = await this.call(() => this.jobs!.getJob(recordingId));

    if (!job) {
      return;
    }

    const state = await this.call(() => job.getState());

    if (isActiveJobState(state)) {
      return;
    }

    try {
      await this.call(() => job.remove());
    } catch (error) {
      if (error instanceof TranscriptionQueueUnavailableError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Не удалось убрать задачу транскрипции ${recordingId}: ${message}`,
      );
    }
  }

  private async state(recordingId: string): Promise<string | null> {
    const job = await this.jobs?.getJob(recordingId);

    if (!job) {
      return null;
    }

    return job.getState();
  }

  private async call<T>(work: () => Promise<T>): Promise<T> {
    if (!this.jobs) {
      return work();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    const pending = work();
    void pending.catch(() => undefined);

    try {
      return await Promise.race([
        pending,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            reject(new TranscriptionQueueUnavailableError());
          }, REDIS_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
