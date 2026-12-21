import { Injectable } from '@nestjs/common';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto.js';
import { RoomsService } from '../rooms/rooms.service.js';
import { UsersService } from '../users/users.service.js';
import {
  AdminRoomRelation,
  AdminUserRoomDto,
  AdminUserRoomListDto,
} from './dto/admin-user-room.dto.js';

@Injectable()
export class AdminUserRoomsService {
  constructor(
    private readonly usersService: UsersService,
    private readonly roomsService: RoomsService,
  ) {}

  async list(
    userId: number,
    query: PaginationQueryDto,
  ): Promise<AdminUserRoomListDto> {
    await this.usersService.getById(userId);

    const rooms = await this.roomsService.listAccessibleWithStats(
      userId,
      query,
    );

    return {
      items: rooms.items.map((room) => this.toDto(room, userId)),
      total: rooms.total,
      page: rooms.page,
      limit: rooms.limit,
    };
  }

  private toDto(
    room: Awaited<
      ReturnType<RoomsService['listAccessibleWithStats']>
    >['items'][number],
    userId: number,
  ): AdminUserRoomDto {
    return {
      id: room.id,
      title: room.name,
      access: room.accessType,
      owner: { id: room.owner.id, name: room.owner.name },
      memberCount: room._count.members + 1,
      documentCount: room._count.documents,
      createdAt: room.createdAt,
      relation:
        room.ownerId === userId
          ? AdminRoomRelation.OWNER
          : AdminRoomRelation.MEMBER,
    };
  }
}
