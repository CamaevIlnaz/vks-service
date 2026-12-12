import { Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { RecordingTranscriptionService } from './recording-transcription.service.js';
import {
  isFinalAttempt,
  TRANSCRIPTION_QUEUE,
  type TranscriptionJobPayload,
} from './transcription-job.js';

/**
 * Один job за раз. Длинный HTTP-запрос к worker не блокирует цикл событий,
 * поэтому BullMQ успевает продлевать lock на записи в 30–60 минут.
 */
@Processor(TRANSCRIPTION_QUEUE, {
  concurrency: 1,
  lockDuration: 120_000,
  stalledInterval: 60_000,
  maxStalledCount: 2,
})
export class RecordingTranscriptionProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(RecordingTranscriptionProcessor.name);

  constructor(private readonly transcription: RecordingTranscriptionService) {
    super();
  }

  onApplicationBootstrap(): void {
    void this.transcription.recover().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Не удалось восстановить транскрипции: ${message}`);
    });
  }

  async process(job: Job<TranscriptionJobPayload>): Promise<void> {
    await this.transcription.run({
      data: job.data,
      updateData: (data) => job.updateData(data),
    });
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<TranscriptionJobPayload> | undefined,
    error: Error,
  ): Promise<void> {
    const recordingId = job?.data?.recordingId;

    if (!job || !recordingId) {
      return;
    }

    const maxAttempts = job.opts.attempts ?? 1;

    if (!isFinalAttempt(job.attemptsMade, maxAttempts)) {
      this.logger.warn(
        `Повтор транскрипции ${recordingId}, попытка ${job.attemptsMade} из ${maxAttempts}: ${error.message}`,
      );
      return;
    }

    this.logger.error(
      `Транскрипция ${recordingId} не выполнена: ${error.message}`,
    );
    await this.transcription.markFailed(recordingId, error.message);
  }
}
