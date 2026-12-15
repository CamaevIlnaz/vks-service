import { Injectable, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import * as z from 'zod';
import { RoomAccessType } from '../../../generated/prisma/client.js';
import { SLUG_PATTERN } from '../../rooms/room-access.js';
import { RoomsService } from '../../rooms/rooms.service.js';
import { ConfirmationService } from '../auth/confirmation.service.js';
import { mcpActor } from '../common/mcp-actor.js';
import { McpAuditInterceptor } from '../common/mcp-audit.interceptor.js';
import { pagination, textOrUndefined } from '../common/mcp-query.js';
import {
  confirmationIdSchema,
  limitSchema,
  pageSchema,
  userIdSchema,
  uuidSchema,
} from '../common/mcp-schemas.js';

const accessTypeSchema = z
  .enum(RoomAccessType)
  .describe(
    'OPEN — вход по ссылке, включая гостей. CLOSED — только владелец и добавленные участники',
  );

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(64)
  .regex(
    SLUG_PATTERN,
    'slug может содержать только a-z, 0-9 и одиночные дефисы',
  )
  .describe('Ссылка комнаты');

const createSchema = z.object({
  name: z.string().trim().min(1).max(100).describe('Название комнаты'),
  slug: slugSchema
    .optional()
    .describe('Если не указан, сервер сгенерирует случайную ссылку'),
  accessType: accessTypeSchema.optional(),
});

const updateSchema = z.object({
  roomId: uuidSchema.describe('UUID комнаты'),
  name: z.string().trim().min(1).max(100).optional(),
  slug: slugSchema.optional(),
  accessType: accessTypeSchema.optional(),
  confirmationId: confirmationIdSchema,
});

@Injectable()
@UseInterceptors(McpAuditInterceptor)
export class RoomsTools {
  constructor(
    private readonly rooms: RoomsService,
    private readonly confirmations: ConfirmationService,
  ) {}

  @Tool({
    name: 'list_rooms',
    description:
      'Комнаты, которыми пользователь владеет или в которые его добавили. Чужие комнаты не попадают в список.',
    inputSchema: z.object({ page: pageSchema, limit: limitSchema }),
    annotations: { readOnlyHint: true },
    scopes: ['rooms:read'],
  })
  list(input: { page: number; limit: number }, ctx: McpContext) {
    return this.rooms.list(
      mcpActor(ctx).userId,
      pagination(input.page, input.limit),
    );
  }

  @Tool({
    name: 'get_room',
    description:
      'Комната по id, если пользователь владелец или участник. Для остальных ответ такой же, как будто комнаты нет.',
    inputSchema: z.object({ roomId: uuidSchema.describe('UUID комнаты') }),
    annotations: { readOnlyHint: true },
    scopes: ['rooms:read'],
  })
  get(input: { roomId: string }, ctx: McpContext) {
    return this.rooms.getAccessible(mcpActor(ctx).userId, input.roomId);
  }

  @Tool({
    name: 'create_room',
    description:
      'Создаёт постоянную комнату. OPEN пускает по ссылке, CLOSED — только владельца и список участников.',
    inputSchema: createSchema,
    scopes: ['rooms:write'],
  })
  create(input: z.infer<typeof createSchema>, ctx: McpContext) {
    return this.rooms.create(mcpActor(ctx).userId, {
      name: input.name,
      slug: input.slug,
      accessType: input.accessType,
    });
  }

  @Tool({
    name: 'update_room',
    description:
      'Меняет название, ссылку или тип доступа своей комнаты. ' +
      'Переход в CLOSED отключает гостей и пользователей вне списка допуска и требует подтверждения в интерфейсе VKS.',
    inputSchema: updateSchema,
    scopes: ['rooms:write'],
  })
  async update(input: z.infer<typeof updateSchema>, ctx: McpContext) {
    const actor = mcpActor(ctx);
    const changes = {
      name: textOrUndefined(input.name),
      slug: input.slug,
      accessType: input.accessType,
    };
    const run = () => this.rooms.update(actor.userId, input.roomId, changes);

    if (input.accessType !== RoomAccessType.CLOSED) {
      return run();
    }

    const room = await this.rooms.getOwned(actor.userId, input.roomId);

    return this.confirmations.guard({
      actor,
      tool: 'update_room',
      payload: { roomId: input.roomId, ...changes },
      summary: `Закрыть комнату «${room.name}»: останутся только владелец и участники`,
      confirmationId: input.confirmationId,
      action: run,
    });
  }

  @Tool({
    name: 'delete_room',
    description:
      'Помечает комнату удалённой и завершает её текущую конференцию. История конференций сохраняется. ' +
      'Нужно подтверждение пользователя в интерфейсе VKS.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['rooms:write'],
  })
  async remove(
    input: { roomId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);
    const room = await this.rooms.getOwned(actor.userId, input.roomId);

    return this.confirmations.guard({
      actor,
      tool: 'delete_room',
      payload: { roomId: input.roomId },
      summary: `Удалить комнату «${room.name}»`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.rooms.remove(actor.userId, input.roomId);

        return { status: 'deleted', roomId: input.roomId };
      },
    });
  }

  @Tool({
    name: 'list_room_members',
    description:
      'Участники закрытого списка допуска. Только владелец. Самого владельца в списке нет.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      page: pageSchema,
      limit: limitSchema,
    }),
    annotations: { readOnlyHint: true },
    scopes: ['rooms:read'],
  })
  listMembers(
    input: { roomId: string; page: number; limit: number },
    ctx: McpContext,
  ) {
    return this.rooms.listMembers(
      mcpActor(ctx).userId,
      input.roomId,
      pagination(input.page, input.limit),
    );
  }

  @Tool({
    name: 'add_room_member',
    description:
      'Добавляет зарегистрированного пользователя в список допуска. Только владелец. Владельца добавлять не нужно.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      userId: userIdSchema.describe('Кого добавить'),
    }),
    scopes: ['rooms:write'],
  })
  addMember(input: { roomId: string; userId: number }, ctx: McpContext) {
    return this.rooms.addMember(mcpActor(ctx).userId, input.roomId, {
      userId: input.userId,
    });
  }

  @Tool({
    name: 'remove_room_member',
    description:
      'Убирает пользователя из списка допуска. В закрытой комнате его активные сессии закрываются. ' +
      'Нужно подтверждение владельца в интерфейсе VKS. История участия сохраняется.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      userId: userIdSchema.describe('Кого убрать из комнаты'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['rooms:write'],
  })
  async removeMember(
    input: { roomId: string; userId: number; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);

    await this.rooms.getOwned(actor.userId, input.roomId);

    return this.confirmations.guard({
      actor,
      tool: 'remove_room_member',
      payload: { roomId: input.roomId, userId: input.userId },
      summary: `Убрать пользователя ${input.userId} из комнаты ${input.roomId}`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.rooms.removeMember(actor.userId, input.roomId, input.userId);

        return {
          status: 'removed',
          roomId: input.roomId,
          userId: input.userId,
        };
      },
    });
  }
}
