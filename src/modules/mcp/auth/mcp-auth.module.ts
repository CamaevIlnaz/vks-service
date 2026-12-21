import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module.js';
import { RecordingsModule } from '../../recordings/recordings.module.js';
import { PrismaModule } from '../../../prisma/prisma.module.js';
import { AiAssistantsController } from './ai-assistants.controller.js';
import { BrowserSessionService } from './browser-session.service.js';
import { ConfirmationService } from './confirmation.service.js';
import { MediaLinkController } from './media-link.controller.js';
import { MediaLinkService } from './media-link.service.js';
import { McpTokenVerifier } from './mcp-token.verifier.js';
import {
  OauthController,
  OauthMetadataController,
} from './oauth.controller.js';
import { OauthService } from './oauth.service.js';

@Module({
  imports: [PrismaModule, AuthModule, RecordingsModule],
  controllers: [
    OauthController,
    OauthMetadataController,
    MediaLinkController,
    AiAssistantsController,
  ],
  providers: [
    OauthService,
    BrowserSessionService,
    ConfirmationService,
    McpTokenVerifier,
    MediaLinkService,
  ],
  exports: [McpTokenVerifier, ConfirmationService, MediaLinkService],
})
export class McpAuthModule {}
