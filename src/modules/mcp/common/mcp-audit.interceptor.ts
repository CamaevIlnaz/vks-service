import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { McpExecutionContext } from '@nestjs/mcp';
import { Observable, tap } from 'rxjs';

const WRITE_TOOLS = new Set([
  'create_meeting',
  'update_meeting',
  'delete_meeting',
  'create_room',
  'update_room',
  'delete_room',
  'add_room_member',
  'remove_room_member',
  'create_document',
  'update_document',
  'delete_document',
  'create_recording',
  'stop_recording',
  'update_recording',
  'delete_recording',
  'share_recording',
  'revoke_recording_share',
  'start_transcription',
  'update_transcript_segment',
  'delete_transcript_segment',
  'delete_transcription',
]);

@Injectable()
export class McpAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger('McpAudit');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType<string>() !== 'mcp') {
      return next.handle();
    }

    const mcp = McpExecutionContext.create(context);
    const name = mcp.getName() ?? 'unknown';

    if (!WRITE_TOOLS.has(name)) {
      return next.handle();
    }

    const auth = mcp.getAuthInfo();
    const extra = auth?.extra as
      { userId?: number; clientName?: string } | undefined;
    const who = `user=${extra?.userId ?? 'unknown'} client=${auth?.clientId ?? 'unknown'} clientName=${extra?.clientName ?? 'unknown'}`;

    return next.handle().pipe(
      tap({
        next: () => {
          this.logger.log(`${who} tool=${name} result=ok`);
        },
        error: (error: unknown) => {
          const message =
            error instanceof HttpException ? error.message : 'error';

          this.logger.warn(
            `${who} tool=${name} result=error message=${message}`,
          );
        },
      }),
    );
  }
}
