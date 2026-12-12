import { forwardRef, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { ConferencesModule } from '../conferences/conferences.module.js';
import { MediaModule } from '../media/media.module.js';
import { RoomAccessModule } from '../rooms/room-access.module.js';
import { EgressRecordingsService } from './egress-recordings.service.js';
import { RecordingAudioService } from './recording-audio.service.js';
import { RecordingBodyParser } from './recording-upload.js';
import { RecordingsController } from './recordings.controller.js';
import { RecordingsScheduler } from './recordings.scheduler.js';
import { RecordingsService } from './recordings.service.js';
import { StorageService } from './storage.service.js';

@Module({
  imports: [
    PrismaModule,
    RoomAccessModule,
    forwardRef(() => MediaModule),
    forwardRef(() => ConferencesModule),
  ],
  controllers: [RecordingsController],
  providers: [
    RecordingsService,
    RecordingAudioService,
    EgressRecordingsService,
    StorageService,
    RecordingsScheduler,
    RecordingBodyParser,
  ],
  exports: [EgressRecordingsService, RecordingAudioService],
})
export class RecordingsModule {}
