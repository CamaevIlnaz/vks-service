import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EgressRecordingsService } from './egress-recordings.service.js';
import { RecordingsService } from './recordings.service.js';

@Injectable()
export class RecordingsScheduler {
  private readonly logger = new Logger(RecordingsScheduler.name);
  private cleaning = false;
  private reconciling = false;

  constructor(
    private readonly recordingsService: RecordingsService,
    private readonly egressRecordings: EgressRecordingsService,
  ) {}

  /** Подбирает загрузки, которые оборвались вместе с процессом, и файлы удалённых записей. */
  @Cron(CronExpression.EVERY_HOUR)
  async handleTick(): Promise<void> {
    if (process.env.VITEST || this.cleaning) {
      return;
    }

    this.cleaning = true;

    try {
      await this.recordingsService.cleanupStoredFiles();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Ошибка очистки записей: ${message}`);
    } finally {
      this.cleaning = false;
    }
  }

  /** Потерянный webhook не должен оставлять серверную запись в RECORDING или PROCESSING. */
  @Cron(CronExpression.EVERY_MINUTE)
  async reconcileEgress(): Promise<void> {
    if (process.env.VITEST || this.reconciling) {
      return;
    }

    this.reconciling = true;

    try {
      await this.egressRecordings.reconcile();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Ошибка сверки записей Egress: ${message}`);
    } finally {
      this.reconciling = false;
    }
  }
}
