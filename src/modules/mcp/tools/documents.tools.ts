import { Injectable, UseInterceptors } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import * as z from 'zod';
import { DocumentListQueryDto } from '../../documents/dto/document-list-query.dto.js';
import {
  DOCUMENT_CONTENT_MAX_LENGTH,
  DocumentsService,
} from '../../documents/documents.service.js';
import { ConfirmationService } from '../auth/confirmation.service.js';
import { mcpActor } from '../common/mcp-actor.js';
import { McpAuditInterceptor } from '../common/mcp-audit.interceptor.js';
import {
  confirmationIdSchema,
  limitSchema,
  pageSchema,
  uuidSchema,
} from '../common/mcp-schemas.js';

const titleSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('Название документа');

const contentSchema = z
  .string()
  .max(DOCUMENT_CONTENT_MAX_LENGTH)
  .describe(
    'Полный текст документа. Он записывается в общий Y.Text content и не заменяет yjsState сырым SQL',
  );

const listSchema = z.object({
  roomId: uuidSchema.describe('UUID комнаты владельца'),
  page: pageSchema,
  limit: limitSchema,
  search: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe('Поиск по названию без учёта регистра'),
  sortBy: z
    .enum(['title', 'createdAt', 'updatedAt'])
    .default('updatedAt')
    .describe('Поле сортировки'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

@Injectable()
@UseInterceptors(McpAuditInterceptor)
export class DocumentsTools {
  constructor(
    private readonly documents: DocumentsService,
    private readonly confirmations: ConfirmationService,
  ) {}

  @Tool({
    name: 'list_documents',
    description:
      'Документы комнаты, которой владеет текущий пользователь. Содержимое в список не входит.',
    inputSchema: listSchema,
    annotations: { readOnlyHint: true },
    scopes: ['documents:read'],
  })
  list(input: z.infer<typeof listSchema>, ctx: McpContext) {
    const query = new DocumentListQueryDto();

    query.page = input.page;
    query.limit = input.limit;
    query.search = input.search || undefined;
    query.sortBy = input.sortBy;
    query.sortOrder = input.sortOrder;

    return this.documents.list(mcpActor(ctx).userId, input.roomId, query);
  }

  @Tool({
    name: 'get_document',
    description:
      'Метаданные и актуальный текст документа владельца комнаты. ' +
      'Если редактор сейчас открыт, текст берётся из памяти Hocuspocus. ' +
      'Распознавание и перезапись состояния не запускаются. Длинный текст обрезается.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      documentId: uuidSchema.describe('UUID документа'),
    }),
    annotations: { readOnlyHint: true },
    scopes: ['documents:read'],
  })
  get(input: { roomId: string; documentId: string }, ctx: McpContext) {
    return this.documents.readWithContent(
      mcpActor(ctx).userId,
      input.roomId,
      input.documentId,
    );
  }

  @Tool({
    name: 'create_document',
    description:
      'Создаёт пустой документ в своей комнате. Необязательный content сразу записывается через Yjs.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      title: titleSchema,
      content: contentSchema.optional(),
    }),
    scopes: ['documents:write'],
  })
  async create(
    input: { roomId: string; title: string; content?: string },
    ctx: McpContext,
  ) {
    const userId = mcpActor(ctx).userId;
    const created = await this.documents.create(userId, input.roomId, {
      title: input.title,
    });

    if (input.content === undefined) {
      return this.documents.readWithContent(userId, input.roomId, created.id);
    }

    return this.documents.updateWithContent(userId, input.roomId, created.id, {
      content: input.content,
    });
  }

  @Tool({
    name: 'update_document',
    description:
      'Меняет название и/или полный текст документа владельца комнаты. ' +
      'Текст применяется транзакцией Yjs через Hocuspocus, yjsState напрямую не обновляется. ' +
      'Нужно передать title, content или оба поля.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      documentId: uuidSchema.describe('UUID документа'),
      title: titleSchema.optional(),
      content: contentSchema.optional(),
    }),
    scopes: ['documents:write'],
  })
  update(
    input: {
      roomId: string;
      documentId: string;
      title?: string;
      content?: string;
    },
    ctx: McpContext,
  ) {
    return this.documents.updateWithContent(
      mcpActor(ctx).userId,
      input.roomId,
      input.documentId,
      { title: input.title, content: input.content },
    );
  }

  @Tool({
    name: 'delete_document',
    description:
      'Логически удаляет документ своей комнаты после подтверждения в интерфейсе VKS. ' +
      'Ссылки в истории конференций сохраняются.',
    inputSchema: z.object({
      roomId: uuidSchema.describe('UUID комнаты'),
      documentId: uuidSchema.describe('UUID документа'),
      confirmationId: confirmationIdSchema,
    }),
    annotations: { destructiveHint: true },
    scopes: ['documents:write'],
  })
  async remove(
    input: { roomId: string; documentId: string; confirmationId?: string },
    ctx: McpContext,
  ) {
    const actor = mcpActor(ctx);
    const document = await this.documents.getOne(
      actor.userId,
      input.roomId,
      input.documentId,
    );

    return this.confirmations.guard({
      actor,
      tool: 'delete_document',
      payload: { roomId: input.roomId, documentId: input.documentId },
      summary: `Удалить документ «${document.title}»`,
      confirmationId: input.confirmationId,
      action: async () => {
        await this.documents.remove(
          actor.userId,
          input.roomId,
          input.documentId,
        );

        return { status: 'deleted', documentId: input.documentId };
      },
    });
  }
}
