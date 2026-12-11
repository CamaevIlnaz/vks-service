import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { RoomAccessModule } from '../rooms/room-access.module.js';
import { RecordingBodyParser } from './recording-upload.js';
import { RecordingsController } from './recordings.controller.js';
import { RecordingsScheduler } from './recordings.scheduler.js';
import { RecordingsService } from './recordings.service.js';
import { StorageService } from './storage.service.js';

@Module({
  imports: [PrismaModule, RoomAccessModule],
  controllers: [RecordingsController],
  providers: [
    RecordingsService,
    StorageService,
    RecordingsScheduler,
    RecordingBodyParser,
  ],
})
export class RecordingsModule {}
