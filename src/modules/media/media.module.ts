import { forwardRef, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { ConferencesModule } from '../conferences/conferences.module.js';
import { RecordingsModule } from '../recordings/recordings.module.js';
import { RoomAccessModule } from '../rooms/room-access.module.js';
import { LivekitWebhookController } from './livekit-webhook.controller.js';
import { LiveKitEgressService } from './livekit-egress.service.js';
import { LivekitService } from './livekit.service.js';
import { MediaController } from './media.controller.js';
import { MediaPresenceService } from './media-presence.service.js';
import { MediaScheduler } from './media.scheduler.js';
import { MediaService } from './media.service.js';

@Module({
  imports: [
    PrismaModule,
    RoomAccessModule,
    forwardRef(() => ConferencesModule),
    forwardRef(() => RecordingsModule),
  ],
  controllers: [MediaController, LivekitWebhookController],
  providers: [
    LivekitService,
    LiveKitEgressService,
    MediaPresenceService,
    MediaService,
    MediaScheduler,
  ],
  exports: [
    MediaService,
    LivekitService,
    LiveKitEgressService,
    MediaPresenceService,
  ],
})
export class MediaModule {}
