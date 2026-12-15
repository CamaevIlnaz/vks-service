import { Injectable, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import * as z from 'zod';
import { RECORDING_TITLE_MAX_LENGTH } from '../../recordings/recording.constants.js';
import { RecordingListQueryDto } from '../../recordings/dto/recording-list-query.dto.js';
import { RecordingsService } from '../../recordings/recordings.service.js';
import { ConfirmationService } from '../auth/confirmation.service.js';
import { MediaLinkService } from '../auth/media-link.service.js';
import { mcpActor } from '../common/mcp-actor.js';
import { McpAuditInterceptor } from '../common/mcp-audit.interceptor.js';
import { textOrUndefined } from '../common/mcp-query.js';
import {
  confirmationIdSchema,
  limitSchema,
  meetingInstantSchema,
  userIdSchema,
  uuidSchema,
} from '../common/mcp-schemas.js';

const titleSchema = z
  .string()
  .trim()
  .min(1)
  .max(RECORDING_TITLE_MAX_LENGTH)
  .describe('Название записи');

const listSchema = z.object({
  roomId: uuidSchema.optional().describe('Оставить записи только этой комнаты'),
  scope: z
    .enum(['mine', 'shared', 'all'])
    .default('all')
    .describe(
      'mine — созданные мной, shared — выданные мне, all — все доступные',
    ),
  search: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe('Поиск по названию без учёта регистра'),
  from: meetingInstantSchema
    .optional()
    .describe('createdAt не раньше этой даты'),
  to: meetingInstantSchema.optional().describe('createdAt раньше этой даты'),
  limit: limitSchema,
  cursor: z
    .string()
    .max(512)
    .optional()
    .describe('nextCursor предыдущей страницы'),
});

@Injectable()
@UseInterceptors(McpAuditInterceptor)
export class RecordingsTools {
  constructor(
    private readonly recordings: RecordingsService,
    private readonly links: MediaLinkService,
    private readonly confirmations: ConfirmationService,
  ) {}

  @Tool({
    name: 'list_recordings',
    description:
      'Записи, которые пользователь создал, видит как владелец комнаты или получил по доступу. ' +
      'Файл в ответ не входит. Страницы идут курсором, сначала новые.',
    inputSchema: listSchema,
    annotations: { readOnlyHint: true },
    scopes: ['recordings:read'],
  })
  list(input: z.infer<typeof listSchema>, ctx: McpContext) {
    const query = new RecordingListQueryDto();

    query.roomId = input.roomId;
    query.scope = input.scope;
    query.search = input.search || undefined;
    query.from = input.from;
    query.to = input.to;
    query.limit = input.limit;
    query.cursor = input.cursor;

    return this.recordings.list(mcpActor(ctx).userId, query);
  }

  @Tool({
    name: 'get_recording',
    description:
      'Метаданные записи без файла, ключа хранилища и внутреннего пути.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
    }),
    annotations: { readOnlyHint: true },
    scopes: ['recordings:read'],
  })
  get(input: { recordingId: string }, ctx: McpContext) {
    return this.recordings.getOne(mcpActor(ctx).userId, input.recordingId);
  }

  @Tool({
    name: 'create_recording',
    description:
      'Запускает серверную запись активной конференции через LiveKit Egress. ' +
      'Клиентскую загрузку файла этот инструмент не начинает.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты с активной конференцией'),
      title: titleSchema,
    }),
    scopes: ['recordings:write'],
  })
  create(input: { roomId: string; title: string }, ctx: McpContext) {
    return this.recordings.create(mcpActor(ctx).userId, {
      roomId: input.roomId,
      title: input.title,
      source: 'LIVEKIT_EGRESS',
    });
  }

  @Tool({
    name: 'stop_recording',
    description:
      'Останавливает серверную запись. Это необратимо для текущего захвата и требует подтверждения в интерфейсе VKS.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['recordings:write'],
  })
  async stop(
    input: { recordingId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);
    const recording = await this.recordings.getOne(
      actor.userId,
      input.recordingId,
    );

    return this.confirmations.guard({
      actor,
      tool: 'stop_recording',
      payload: { recordingId: input.recordingId },
      summary: `Остановить запись «${recording.title}»`,
      confirmationId: input.confirmationId,
      action: () => this.recordings.stop(actor.userId, input.recordingId),
    });
  }

  @Tool({
    name: 'update_recording',
    description:
      'Меняет название записи. Это может создатель или владелец комнаты.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
      title: titleSchema,
    }),
    scopes: ['recordings:write'],
  })
  update(input: { recordingId: string; title: string }, ctx: McpContext) {
    return this.recordings.update(mcpActor(ctx).userId, input.recordingId, {
      title: textOrUndefined(input.title) ?? input.title,
    });
  }

  @Tool({
    name: 'delete_recording',
    description:
      'Удаляет запись существующим механизмом: доступ, файл и строка. ' +
      'Нужно подтверждение в интерфейсе VKS. MP4 в ответ не возвращается.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['recordings:write'],
  })
  async remove(
    input: { recordingId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);
    const recording = await this.recordings.getOne(
      actor.userId,
      input.recordingId,
    );

    return this.confirmations.guard({
      actor,
      tool: 'delete_recording',
      payload: { recordingId: input.recordingId },
      summary: `Удалить запись «${recording.title}»`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.recordings.remove(actor.userId, input.recordingId);

        return { status: 'deleted', recordingId: input.recordingId };
      },
    });
  }

  @Tool({
    name: 'list_recording_shares',
    description:
      'Кому выдан доступ к записи. Только создатель или владелец комнаты. Истёкшие доступы не возвращаются.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
    }),
    annotations: { readOnlyHint: true },
    scopes: ['recordings:read'],
  })
  listShares(input: { recordingId: string }, ctx: McpContext) {
    return this.recordings.listShares(mcpActor(ctx).userId, input.recordingId);
  }

  @Tool({
    name: 'share_recording',
    description:
      'Выдаёт пользователю просмотр и скачивание записи. В комнату это его не добавляет. ' +
      'Создатель и владелец комнаты уже имеют доступ.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
      userId: userIdSchema.describe('Кому выдать доступ'),
      expiresAt: meetingInstantSchema
        .nullable()
        .optional()
        .describe(
          'Когда доступ истечёт. null или поле отсутствует — без срока',
        ),
    }),
    scopes: ['recordings:write'],
  })
  share(
    input: { recordingId: string; userId: number; expiresAt?: string | null },
    ctx: McpContext,
  ) {
    return this.recordings.share(mcpActor(ctx).userId, input.recordingId, {
      userId: input.userId,
      expiresAt: input.expiresAt,
    });
  }

  @Tool({
    name: 'revoke_recording_share',
    description:
      'Отзывает выданный доступ к записи после подтверждения в интерфейсе VKS.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID записи'),
      userId: userIdSchema.describe('У кого забрать доступ'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['recordings:write'],
  })
  async revokeShare(
    input: { recordingId: string; userId: number; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);

    await this.recordings.getOne(actor.userId, input.recordingId);

    return this.confirmations.guard({
      actor,
      tool: 'revoke_recording_share',
      payload: { recordingId: input.recordingId, userId: input.userId },
      summary: `Отозвать доступ пользователя ${input.userId} к записи ${input.recordingId}`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.recordings.revoke(
          actor.userId,
          input.recordingId,
          input.userId,
        );

        return {
          status: 'revoked',
          recordingId: input.recordingId,
          userId: input.userId,
        };
      },
    });
  }

  @Tool({
    name: 'get_recording_link',
    description:
      'Короткая защищённая ссылка на существующий поток просмотра или скачивания. ' +
      'Ссылка живёт 10 минут, право проверяется при открытии. Содержимое MP4 в ответ не кладётся.',
    inputSchema: z.object({
      recordingId: uuidSchema.describe('UUID готовой записи'),
      disposition: z
        .enum(['play', 'download'])
        .default('play')
        .describe('play — смотреть в браузере, download — скачать'),
    }),
    annotations: { readOnlyHint: true },
    scopes: ['recordings:read'],
  })
  link(
    input: { recordingId: string; disposition: 'play' | 'download' },
    ctx: McpContext,
  ) {
    return this.links.issue(
      mcpActor(ctx).userId,
      input.recordingId,
      input.disposition === 'download' ? 'attachment' : 'inline',
    );
  }
}
