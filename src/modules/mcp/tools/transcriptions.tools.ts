import { Injectable, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import * as z from 'zod';
import { RecordingTranscriptionStatus } from '../../../generated/prisma/client.js';
import { RecordingTranscriptionService } from '../../recordings/recording-transcription.service.js';
import { ConfirmationService } from '../auth/confirmation.service.js';
import { mcpActor } from '../common/mcp-actor.js';
import { McpAuditInterceptor } from '../common/mcp-audit.interceptor.js';
import {
  confirmationIdSchema,
  limitSchema,
  pageSchema,
  uuidSchema,
} from '../common/mcp-schemas.js';

const recordingIdSchema = uuidSchema.describe('UUID записи');
const segmentTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(5000)
  .describe('Исправленный текст реплики. Участник и метки времени сохраняются');

@Injectable()
@UseInterceptors(McpAuditInterceptor)
export class TranscriptionsTools {
  constructor(
    private readonly transcriptions: RecordingTranscriptionService,
    private readonly confirmations: ConfirmationService,
  ) {}

  @Tool({
    name: 'list_transcriptions',
    description:
      'Расшифровки записей, которые пользователь может смотреть. Распознавание при этом не запускается.',
    inputSchema: z.object({
      page: pageSchema,
      limit: limitSchema,
      recordingId: recordingIdSchema.optional(),
      status: z
        .enum(RecordingTranscriptionStatus)
        .optional()
        .describe('PENDING, PROCESSING, COMPLETED или FAILED'),
    }),
    annotations: { readOnlyHint: true },
    scopes: ['transcriptions:read'],
  })
  list(
    input: {
      page: number;
      limit: number;
      recordingId?: string;
      status?: RecordingTranscriptionStatus;
    },
    ctx: McpContext,
  ) {
    return this.transcriptions.listForUser(mcpActor(ctx).userId, input);
  }

  @Tool({
    name: 'get_transcription',
    description:
      'Статус расшифровки и число реплик. Полный текст читается через get_transcript_segments. ' +
      'Повторное распознавание не запускается.',
    inputSchema: z.object({ recordingId: recordingIdSchema }),
    annotations: { readOnlyHint: true },
    scopes: ['transcriptions:read'],
  })
  async get(input: { recordingId: string }, ctx: McpContext) {
    const userId = mcpActor(ctx).userId;
    const status = await this.transcriptions.status(userId, input.recordingId);
    const segments = await this.transcriptions.listSegments(
      userId,
      input.recordingId,
      1,
      1,
    );

    return {
      recordingId: input.recordingId,
      ...status,
      segmentCount: segments.total,
    };
  }

  @Tool({
    name: 'start_transcription',
    description:
      'Ставит распознавание GigaAM в существующую очередь. Модель из MCP не вызывается. ' +
      'Повторный запуск обновляет ту же задачу записи, а не создаёт вторую.',
    inputSchema: z.object({ recordingId: recordingIdSchema }),
    scopes: ['transcriptions:write'],
  })
  start(input: { recordingId: string }, ctx: McpContext) {
    return this.transcriptions.request(mcpActor(ctx).userId, input.recordingId);
  }

  @Tool({
    name: 'get_transcription_status',
    description: 'Статус задачи расшифровки без повторного распознавания.',
    inputSchema: z.object({ recordingId: recordingIdSchema }),
    annotations: { readOnlyHint: true },
    scopes: ['transcriptions:read'],
  })
  status(input: { recordingId: string }, ctx: McpContext) {
    return this.transcriptions.status(mcpActor(ctx).userId, input.recordingId);
  }

  @Tool({
    name: 'get_transcript_segments',
    description:
      'Реплики расшифровки постранично: участник, текст и метки времени аудио и MP4. ' +
      'Чтение не запускает GigaAM и не меняет реплики.',
    inputSchema: z.object({
      recordingId: recordingIdSchema,
      page: pageSchema,
      limit: limitSchema,
    }),
    annotations: { readOnlyHint: true },
    scopes: ['transcriptions:read'],
  })
  segments(
    input: { recordingId: string; page: number; limit: number },
    ctx: McpContext,
  ) {
    return this.transcriptions.listSegments(
      mcpActor(ctx).userId,
      input.recordingId,
      input.page,
      input.limit,
    );
  }

  @Tool({
    name: 'update_transcript_segment',
    description:
      'Исправляет текст одной реплики. participantId, дорожка и временные метки остаются. ' +
      'Повторное распознавание не запускается.',
    inputSchema: z.object({
      recordingId: recordingIdSchema,
      segmentId: uuidSchema.describe('UUID реплики'),
      text: segmentTextSchema,
    }),
    scopes: ['transcriptions:write'],
  })
  updateSegment(
    input: { recordingId: string; segmentId: string; text: string },
    ctx: McpContext,
  ) {
    return this.transcriptions.updateSegment(
      mcpActor(ctx).userId,
      input.recordingId,
      input.segmentId,
      input.text,
    );
  }

  @Tool({
    name: 'delete_transcript_segment',
    description:
      'Удаляет одну ошибочную реплику после подтверждения в интерфейсе VKS. ' +
      'Остальные реплики и задача распознавания не перезапускаются.',
    inputSchema: z.object({
      recordingId: recordingIdSchema,
      segmentId: uuidSchema.describe('UUID реплики'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['transcriptions:write'],
  })
  async deleteSegment(
    input: { recordingId: string; segmentId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);

    await this.transcriptions.status(actor.userId, input.recordingId);

    return this.confirmations.guard({
      actor,
      tool: 'delete_transcript_segment',
      payload: {
        recordingId: input.recordingId,
        segmentId: input.segmentId,
      },
      summary: `Удалить реплику ${input.segmentId} из расшифровки записи ${input.recordingId}`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.transcriptions.deleteSegment(
          actor.userId,
          input.recordingId,
          input.segmentId,
        );

        return { status: 'deleted', segmentId: input.segmentId };
      },
    });
  }

  @Tool({
    name: 'delete_transcription',
    description:
      'Удаляет расшифровку и её реплики после подтверждения в интерфейсе VKS. ' +
      'Файл записи остаётся. Пока распознавание идёт, удаление отклоняется и заново не ставится.',
    inputSchema: z.object({
      recordingId: recordingIdSchema,
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['transcriptions:write'],
  })
  async remove(
    input: { recordingId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);

    await this.transcriptions.status(actor.userId, input.recordingId);

    return this.confirmations.guard({
      actor,
      tool: 'delete_transcription',
      payload: { recordingId: input.recordingId },
      summary: `Удалить расшифровку записи ${input.recordingId}`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.transcriptions.deleteTranscription(
          actor.userId,
          input.recordingId,
        );

        return { status: 'deleted', recordingId: input.recordingId };
      },
    });
  }

  @Tool({
    name: 'search_transcriptions',
    description:
      'Ищет текст по расшифровкам, которые пользователь может читать. ' +
      'Возвращает короткие фрагменты, участника и метки времени. Распознавание не запускается.',
    inputSchema: z.object({
      text: z
        .string()
        .trim()
        .min(2)
        .max(200)
        .describe('Фрагмент текста, от 2 символов'),
      recordingId: recordingIdSchema.optional(),
      page: pageSchema,
      limit: limitSchema,
    }),
    annotations: { readOnlyHint: true },
    scopes: ['transcriptions:read'],
  })
  search(
    input: {
      text: string;
      recordingId?: string;
      page: number;
      limit: number;
    },
    ctx: McpContext,
  ) {
    return this.transcriptions.search(mcpActor(ctx).userId, input);
  }
}
