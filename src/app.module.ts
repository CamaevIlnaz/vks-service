import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { appConfig } from './config/app.config.js';
import { authConfig } from './config/auth.config.js';
import { collaborationConfig } from './config/collaboration.config.js';
import { livekitConfig } from './config/livekit.config.js';
import { mailConfig } from './config/mail.config.js';
import { recordingsConfig } from './config/recordings.config.js';
import { mcpConfig } from './config/mcp.config.js';
import { transcriptionConfig } from './config/transcription.config.js';
import { yandexConfig } from './config/yandex.config.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { ConferencesModule } from './modules/conferences/conferences.module.js';
import { DocumentsModule } from './modules/documents/documents.module.js';
import { McpModule } from './modules/mcp/mcp.module.js';
import { MediaModule } from './modules/media/media.module.js';
import { MeetingsModule } from './modules/meetings/meetings.module.js';
import { RecordingsModule } from './modules/recordings/recordings.module.js';
import { RoomsModule } from './modules/rooms/rooms.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        appConfig,
        authConfig,
        livekitConfig,
        collaborationConfig,
        mailConfig,
        recordingsConfig,
        transcriptionConfig,
        mcpConfig,
        yandexConfig,
      ],
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    UsersModule,
    AuthModule,
    AdminModule,
    RoomsModule,
    MeetingsModule,
    RecordingsModule,
    ConferencesModule,
    DocumentsModule,
    MediaModule,
    McpModule,
  ],
})
export class AppModule {}
