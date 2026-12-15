import { Injectable, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import * as z from 'zod';
import {
  MEETING_ATTENDEE_LIMIT,
  MEETING_DESCRIPTION_MAX_LENGTH,
  MEETING_TITLE_MAX_LENGTH,
} from '../../meetings/dto/create-meeting.dto.js';
import { MeetingListQueryDto } from '../../meetings/dto/meeting-list-query.dto.js';
import { MeetingsService } from '../../meetings/meetings.service.js';
import { mcpActor } from '../common/mcp-actor.js';
import { McpAuditInterceptor } from '../common/mcp-audit.interceptor.js';
import { emptyToNull, textOrUndefined } from '../common/mcp-query.js';
import {
  confirmationIdSchema,
  limitSchema,
  meetingInstantSchema,
  pageSchema,
  userIdSchema,
  uuidSchema,
} from '../common/mcp-schemas.js';
import { ConfirmationService } from '../auth/confirmation.service.js';

const meetingFields = {
  roomId: uuidSchema.describe('UUID комнаты, в которой пройдёт встреча'),
  title: z
    .string()
    .trim()
    .min(1)
    .max(MEETING_TITLE_MAX_LENGTH)
    .describe('Название встречи'),
  description: z
    .string()
    .max(MEETING_DESCRIPTION_MAX_LENGTH)
    .nullable()
    .optional()
    .describe('Описание. Пустая строка или null очищают его при изменении'),
  startsAt: meetingInstantSchema.describe('Начало встречи'),
  endsAt: meetingInstantSchema.describe('Окончание встречи, позже startsAt'),
  attendeeIds: z
    .array(userIdSchema)
    .max(MEETING_ATTENDEE_LIMIT)
    .default([])
    .describe(
      'Id приглашённых. Организатора не включайте. В закрытую комнату можно звать только владельца и участников комнаты',
    ),
};

const listSchema = z.object({
  page: pageSchema,
  limit: limitSchema,
  from: meetingInstantSchema
    .optional()
    .describe('Нижняя граница: встреча ещё не закончилась к этому моменту'),
  to: meetingInstantSchema
    .optional()
    .describe('Верхняя граница: встреча началась раньше этого момента'),
});

const createSchema = z
  .object(meetingFields)
  .refine((value) => Date.parse(value.endsAt) > Date.parse(value.startsAt), {
    message: 'endsAt должен быть позже startsAt',
    path: ['endsAt'],
  });

const updateSchema = z.object({
  meetingId: uuidSchema.describe('UUID встречи'),
  roomId: meetingFields.roomId.optional(),
  title: meetingFields.title.optional(),
  description: meetingFields.description,
  startsAt: meetingFields.startsAt.optional(),
  endsAt: meetingFields.endsAt.optional(),
  attendeeIds: z
    .array(userIdSchema)
    .max(MEETING_ATTENDEE_LIMIT)
    .optional()
    .describe('Новый полный список приглашённых. Заменяет предыдущий'),
});

@Injectable()
@UseInterceptors(McpAuditInterceptor)
export class MeetingsTools {
  constructor(
    private readonly meetings: MeetingsService,
    private readonly confirmations: ConfirmationService,
  ) {}

  @Tool({
    name: 'list_meetings',
    description:
      'Список встреч текущего пользователя: он организатор или приглашённый, и комната ему всё ещё доступна. ' +
      'Закрытая комната скрывает встречи после исключения из участников.',
    inputSchema: listSchema,
    annotations: { readOnlyHint: true },
    scopes: ['meetings:read'],
  })
  list(input: z.infer<typeof listSchema>, ctx: McpContext) {
    const query = new MeetingListQueryDto();

    query.page = input.page;
    query.limit = input.limit;
    query.from = input.from;
    query.to = input.to;

    return this.meetings.list(mcpActor(ctx).userId, query);
  }

  @Tool({
    name: 'get_meeting',
    description: 'Встреча по id, если она видна текущему пользователю.',
    inputSchema: z.object({
      meetingId: uuidSchema.describe('UUID встречи'),
    }),
    annotations: { readOnlyHint: true },
    scopes: ['meetings:read'],
  })
  get(input: { meetingId: string }, ctx: McpContext) {
    return this.meetings.getOne(mcpActor(ctx).userId, input.meetingId);
  }

  @Tool({
    name: 'create_meeting',
    description:
      'Создаёт встречу в комнате, расписанием которой пользователь может управлять. ' +
      'Приглашение не добавляет человека в комнату и не открывает конференцию. ' +
      'Для закрытой комнаты приглашать можно только владельца и участников.',
    inputSchema: createSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
    scopes: ['meetings:write'],
  })
  create(input: z.infer<typeof createSchema>, ctx: McpContext) {
    return this.meetings.create(mcpActor(ctx).userId, {
      roomId: input.roomId,
      title: input.title,
      description: emptyToNull(input.description),
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      attendeeIds: input.attendeeIds,
    });
  }

  @Tool({
    name: 'update_meeting',
    description:
      'Изменяет встречу. Это может сделать только организатор. ' +
      'Передайте хотя бы одно поле. Смена комнаты и списка приглашённых проверяется заново.',
    inputSchema: updateSchema,
    scopes: ['meetings:write'],
  })
  update(input: z.infer<typeof updateSchema>, ctx: McpContext) {
    return this.meetings.update(mcpActor(ctx).userId, input.meetingId, {
      roomId: input.roomId,
      title: textOrUndefined(input.title),
      description: emptyToNull(input.description),
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      attendeeIds: input.attendeeIds,
    });
  }

  @Tool({
    name: 'delete_meeting',
    description:
      'Удаляет встречу организатора. Сначала вернётся ссылка подтверждения в интерфейсе VKS. ' +
      'Повторный вызов с confirmationId выполняет удаление только после одобрения пользователем.',
    inputSchema: z.object({
      meetingId: uuidSchema.describe('UUID встречи'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true, idempotentHint: false },
    scopes: ['meetings:write'],
  })
  async remove(
    input: { meetingId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);
    const meeting = await this.meetings.getOne(actor.userId, input.meetingId);

    return this.confirmations.guard({
      actor,
      tool: 'delete_meeting',
      payload: { meetingId: input.meetingId },
      summary: `Удалить встречу «${meeting.title}»`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.meetings.remove(actor.userId, input.meetingId);

        return { status: 'deleted', meetingId: input.meetingId };
      },
    });
  }
}
