import { forwardRef, Module } from '@nestjs/common';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { ConferencesModule } from '../conferences/conferences.module.js';
import { MediaModule } from '../media/media.module.js';
import { RoomAccessModule } from '../rooms/room-access.module.js';
import { EgressRecordingsService } from './egress-recordings.service.js';
import { RecordingAudioService } from './recording-audio.service.js';
import { RecordingBodyParser } from './recording-upload.js';
import { RecordingTranscriptionProcessor } from './recording-transcription.processor.js';
import { RecordingTranscriptionService } from './recording-transcription.service.js';
import { RecordingsController } from './recordings.controller.js';
import { RecordingsScheduler } from './recordings.scheduler.js';
import { RecordingsService } from './recordings.service.js';
import { StorageService } from './storage.service.js';
import { TRANSCRIPTION_QUEUE } from './transcription-job.js';
import type { TranscriptionJobPayload } from './transcription-job.js';
import { RecordingTranscriptionQueue } from './transcription-queue.js';
import { TranscriptionWorkerClient } from './transcription-worker.client.js';

const queueImports = process.env.VITEST
  ? []
  : [
      BullModule.forRootAsync({
        useFactory: (config: ConfigService) => {
          const password = config.get<string>('transcription.redis.password');

          return {
            prefix: 'vks',
            connection: {
              host: config.getOrThrow<string>('transcription.redis.host'),
              port: config.getOrThrow<number>('transcription.redis.port'),
              ...(password ? { password } : {}),
              maxRetriesPerRequest: null,
            },
          };
        },
        inject: [ConfigService],
      }),
      BullModule.registerQueueAsync({
        name: TRANSCRIPTION_QUEUE,
        useFactory: (config: ConfigService) => ({
          defaultJobOptions: {
            attempts: config.getOrThrow<number>('transcription.attempts'),
            backoff: {
              type: 'exponential' as const,
              delay: config.getOrThrow<number>('transcription.backoffMs'),
            },
            removeOnComplete: { count: 200 },
            removeOnFail: { count: 200 },
          },
        }),
        inject: [ConfigService],
      }),
    ];

const transcriptionQueue = {
  provide: RecordingTranscriptionQueue,
  useFactory: (
    config: ConfigService,
    jobs?: Queue<TranscriptionJobPayload> | null,
  ) =>
    new RecordingTranscriptionQueue(
      jobs ?? null,
      config.getOrThrow<number>('transcription.attempts'),
      config.getOrThrow<number>('transcription.backoffMs'),
    ),
  inject: process.env.VITEST
    ? [ConfigService]
    : [ConfigService, getQueueToken(TRANSCRIPTION_QUEUE)],
};

@Module({
  imports: [
    PrismaModule,
    RoomAccessModule,
    forwardRef(() => MediaModule),
    forwardRef(() => ConferencesModule),
    ...queueImports,
  ],
  controllers: [RecordingsController],
  providers: [
    RecordingsService,
    RecordingAudioService,
    EgressRecordingsService,
    StorageService,
    RecordingsScheduler,
    RecordingBodyParser,
    TranscriptionWorkerClient,
    transcriptionQueue,
    RecordingTranscriptionService,
    ...(process.env.VITEST ? [] : [RecordingTranscriptionProcessor]),
  ],
  exports: [
    EgressRecordingsService,
    RecordingAudioService,
    RecordingsService,
    RecordingTranscriptionService,
  ],
})
export class RecordingsModule {}
