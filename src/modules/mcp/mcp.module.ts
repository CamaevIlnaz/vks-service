import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { McpModule as NestMcpModule } from '@nestjs/mcp';
import { DocumentsModule } from '../documents/documents.module.js';
import { MeetingsModule } from '../meetings/meetings.module.js';
import { RecordingsModule } from '../recordings/recordings.module.js';
import { RoomsModule } from '../rooms/rooms.module.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { McpAuthModule } from './auth/mcp-auth.module.js';
import { McpTokenVerifier } from './auth/mcp-token.verifier.js';
import { McpAuditInterceptor } from './common/mcp-audit.interceptor.js';
import { MCP_SCOPES } from './common/mcp-scopes.js';
import { DocumentsTools } from './tools/documents.tools.js';
import { MeetingsTools } from './tools/meetings.tools.js';
import { RecordingsTools } from './tools/recordings.tools.js';
import { RoomsTools } from './tools/rooms.tools.js';
import { TranscriptionsTools } from './tools/transcriptions.tools.js';

@Module({
  imports: [
    NestMcpModule.forRootAsync({
      path: 'mcp',
      decorators: [Public()],
      imports: [McpAuthModule],
      inject: [ConfigService, McpTokenVerifier],
      useFactory: (config: ConfigService, verifier: McpTokenVerifier) => ({
        name: 'vks',
        version: '1.0.0',
        title: 'VKS',
        instructions:
          'Это MCP-сервер VKS текущего пользователя. ' +
          'Встречи, комнаты, документы, записи и расшифровки доступны только в пределах его прав, как в основном приложении. ' +
          'Гостевого доступа и истории чужих конференций нет. ' +
          'Удаление и другие разрушительные действия сначала возвращают confirmUrl: пользователь подтверждает их в браузере, ' +
          'и только потом инструмент вызывается снова с confirmationId. Не выдумывай confirmationId и не подставляй confirm: true. ' +
          'Файлы записей не читай целиком: для просмотра или скачивания запроси короткую ссылку. ' +
          'Чтение и правка расшифровки не запускают распознавание заново.',
        auth: {
          verifier,
          resource: config.getOrThrow<string>('mcp.resource'),
          authorizationServers: [config.getOrThrow<string>('mcp.issuer')],
          scopesSupported: [...MCP_SCOPES],
          resourceName: 'VKS',
        },
        http: {
          legacy: 'stateless',
        },
      }),
    }),
    McpAuthModule,
    MeetingsModule,
    RoomsModule,
    DocumentsModule,
    RecordingsModule,
  ],
  providers: [
    McpAuditInterceptor,
    MeetingsTools,
    RoomsTools,
    DocumentsTools,
    RecordingsTools,
    TranscriptionsTools,
  ],
})
export class McpModule {}
