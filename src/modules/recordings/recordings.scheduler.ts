import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { RecordingsService } from './recordings.service.js';

@Injectable()
export class RecordingsScheduler {
  private readonly logger = new Logger(RecordingsScheduler.name);
  private running = false;

  constructor(private readonly recordingsService: RecordingsService) {}

  /** Подбирает загрузки, которые оборвались вместе с процессом, и файлы удалённых записей. */
  @Cron(CronExpression.EVERY_HOUR)
  async handleTick(): Promise<void> {
    if (process.env.VITEST || this.running) {
      return;
    }

    this.running = true;

    try {
      await this.recordingsService.cleanupStoredFiles();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Ошибка очистки записей: ${message}`);
    } finally {
      this.running = false;
    }
  }
}
