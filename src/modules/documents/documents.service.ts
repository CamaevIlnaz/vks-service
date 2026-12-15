import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConferenceStatus, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { ConferenceActor } from '../conferences/conference.types.js';
import { RoomAccessService } from '../rooms/room-access.service.js';
import { DocumentListQueryDto } from './dto/document-list-query.dto.js';
import { DocumentDto, DocumentListDto } from './dto/document.dto.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { CollaborationService } from './collaboration/collaboration.service.js';
import { emptyYjsState } from './collaboration/yjs-state.js';

export const DOCUMENT_CONTENT_MAX_LENGTH = 100_000;
export const DOCUMENT_CONTENT_RESPONSE_MAX_LENGTH = 20_000;

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly collaboration: CollaborationService,
    private readonly roomAccess: RoomAccessService,
  ) {}

  async list(
    ownerId: number,
    roomId: string,
    query: DocumentListQueryDto,
  ): Promise<DocumentListDto> {
    await this.requireOwnedRoom(ownerId, roomId);

    const where: Prisma.RoomDocumentWhereInput = {
      roomId,
      deletedAt: null,
      ...(query.search
        ? { title: { contains: query.search, mode: 'insensitive' } }
        : {}),
    };
    const orderBy: Prisma.RoomDocumentOrderByWithRelationInput[] = [
      { [query.sortBy]: query.sortOrder },
      { id: 'asc' },
    ];
    const [total, documents] = await this.prisma.$transaction([
      this.prisma.roomDocument.count({ where }),
      this.prisma.roomDocument.findMany({
        where,
        orderBy,
        skip: query.skip,
        take: query.limit,
      }),
    ]);

    return {
      items: documents.map((document) => DocumentDto.fromEntity(document)),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async create(
    ownerId: number,
    roomId: string,
    dto: CreateDocumentDto,
  ): Promise<DocumentDto> {
    await this.requireOwnedRoom(ownerId, roomId);

    const document = await this.prisma.roomDocument.create({
      data: {
        roomId,
        createdById: ownerId,
        title: dto.title,
        yjsState: emptyYjsState(),
      },
    });

    return DocumentDto.fromEntity(document);
  }

  async getOne(
    ownerId: number,
    roomId: string,
    documentId: string,
  ): Promise<DocumentDto> {
    await this.requireOwnedRoom(ownerId, roomId);

    const document = await this.findActive(roomId, documentId);

    return DocumentDto.fromEntity(document);
  }

  /**
   * Владелец комнаты переименовывает документ всегда.
   * Остальные — только пока сами находятся на активной конференции этой комнаты.
   */
  async rename(
    actor: ConferenceActor,
    roomId: string,
    documentId: string,
    dto: UpdateDocumentDto,
  ): Promise<DocumentDto> {
    await this.assertCanRename(actor, roomId, documentId);

    const document = await this.prisma.roomDocument.update({
      where: { id: documentId },
      data: { title: dto.title },
    });

    return DocumentDto.fromEntity(document);
  }

  /** Логическое удаление. История конференций сохраняет ссылку и название. */
  async remove(
    ownerId: number,
    roomId: string,
    documentId: string,
  ): Promise<void> {
    await this.requireOwnedRoom(ownerId, roomId);
    await this.findActive(roomId, documentId);
    await this.collaboration.disconnectDocument(documentId);
    await this.prisma.roomDocument.update({
      where: { id: documentId },
      data: { deletedAt: new Date() },
    });
  }

  /** Метаданные и актуальный текст. Бинарное состояние Yjs наружу не отдаётся. */
  async readWithContent(ownerId: number, roomId: string, documentId: string) {
    const document = await this.getOne(ownerId, roomId, documentId);
    const text = await this.collaboration.readText(documentId);
    const truncated = text.length > DOCUMENT_CONTENT_RESPONSE_MAX_LENGTH;

    return {
      ...document,
      content: truncated
        ? text.slice(0, DOCUMENT_CONTENT_RESPONSE_MAX_LENGTH)
        : text,
      contentLength: text.length,
      truncated,
    };
  }

  /**
   * Название меняется существующим переименованием.
   * Текст применяется транзакцией Yjs, а не заменой `yjsState`.
   * Содержимое доступно владельцу комнаты: так же, как чтение и удаление документа.
   */
  async updateWithContent(
    userId: number,
    roomId: string,
    documentId: string,
    input: { title?: string; content?: string },
  ) {
    if (input.title === undefined && input.content === undefined) {
      throw new BadRequestException('Не указаны поля для обновления');
    }

    await this.getOne(userId, roomId, documentId);

    if (
      input.content !== undefined &&
      input.content.length > DOCUMENT_CONTENT_MAX_LENGTH
    ) {
      throw new BadRequestException(
        `Текст документа не длиннее ${DOCUMENT_CONTENT_MAX_LENGTH} символов`,
      );
    }

    if (input.title !== undefined) {
      await this.rename({ kind: 'user', userId }, roomId, documentId, {
        title: input.title,
      });
    }

    if (input.content !== undefined) {
      await this.collaboration.replaceText(documentId, input.content);
    }

    return this.readWithContent(userId, roomId, documentId);
  }

  private async requireOwnedRoom(
    ownerId: number,
    roomId: string,
  ): Promise<void> {
    const room = await this.prisma.room.findFirst({
      where: { id: roomId, ownerId, deletedAt: null },
      select: { id: true },
    });

    if (!room) {
      throw new NotFoundException('Комната не найдена');
    }
  }

  private async assertCanRename(
    actor: ConferenceActor,
    roomId: string,
    documentId: string,
  ): Promise<void> {
    const document = await this.prisma.roomDocument.findFirst({
      where: {
        id: documentId,
        roomId,
        deletedAt: null,
        room: { deletedAt: null },
      },
      select: {
        room: {
          select: {
            id: true,
            ownerId: true,
            accessType: true,
            deletedAt: true,
            status: true,
            type: true,
            expiresAt: true,
          },
        },
      },
    });

    if (!document) {
      throw new NotFoundException('Документ не найден');
    }

    if (actor.kind === 'user' && document.room.ownerId === actor.userId) {
      return;
    }

    const conference = await this.prisma.conference.findFirst({
      where: { roomId, status: ConferenceStatus.ACTIVE },
      select: { id: true },
    });

    if (!conference) {
      return this.denyRenameWithoutConference(roomId, actor);
    }

    const participant = await this.prisma.conferenceParticipant.findFirst({
      where:
        actor.kind === 'user'
          ? { conferenceId: conference.id, userId: actor.userId }
          : { conferenceId: conference.id, guestId: actor.guestId },
      select: { id: true },
    });

    if (!participant) {
      throw new NotFoundException('Документ не найден');
    }

    const openSessions = await this.prisma.conferenceParticipantSession.count({
      where: { participantId: participant.id, leftAt: null },
    });

    if (openSessions === 0) {
      throw new ForbiddenException('Нет активного подключения к конференции');
    }

    const joinError = await this.roomAccess.getJoinError(
      document.room,
      actor.kind === 'user' ? actor.userId : null,
      true,
    );

    if (joinError) {
      throw joinError;
    }
  }

  private async denyRenameWithoutConference(
    roomId: string,
    actor: ConferenceActor,
  ): Promise<never> {
    if (actor.kind === 'guest') {
      const participated = await this.prisma.conferenceParticipant.findFirst({
        where: { guestId: actor.guestId, conference: { roomId } },
        select: { id: true },
      });

      if (participated) {
        throw new ForbiddenException('Конференция завершена');
      }

      throw new NotFoundException('Документ не найден');
    }

    const participated = await this.prisma.conferenceParticipant.findFirst({
      where: { userId: actor.userId, conference: { roomId } },
      select: { id: true },
    });

    if (participated) {
      throw new ForbiddenException(
        'Для редактирования нужна активная конференция',
      );
    }

    throw new NotFoundException('Документ не найден');
  }

  private async findActive(roomId: string, documentId: string) {
    const document = await this.prisma.roomDocument.findFirst({
      where: { id: documentId, roomId, deletedAt: null },
    });

    if (!document) {
      throw new NotFoundException('Документ не найден');
    }

    return document;
  }
}
