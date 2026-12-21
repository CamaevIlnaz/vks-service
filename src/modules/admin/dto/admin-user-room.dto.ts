import { ApiProperty } from '@nestjs/swagger';
import { PaginatedDto } from '../../../common/dto/paginated.dto.js';
import { RoomAccessType } from '../../../generated/prisma/client.js';

export enum AdminRoomRelation {
  OWNER = 'OWNER',
  MEMBER = 'MEMBER',
}

export class AdminRoomOwnerDto {
  @ApiProperty({ example: 1 })
  id: number;

  @ApiProperty({ example: 'Иван Иванов' })
  name: string;
}

export class AdminUserRoomDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Планёрка команды' })
  title: string;

  @ApiProperty({ enum: RoomAccessType, enumName: 'RoomAccessType' })
  access: RoomAccessType;

  @ApiProperty({ type: AdminRoomOwnerDto })
  owner: AdminRoomOwnerDto;

  @ApiProperty({
    example: 4,
    description: 'Владелец и пользователи из списка допуска',
  })
  memberCount: number;

  @ApiProperty({ example: 2, description: 'Неудалённые документы комнаты' })
  documentCount: number;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ enum: AdminRoomRelation, enumName: 'AdminRoomRelation' })
  relation: AdminRoomRelation;
}

export class AdminUserRoomListDto extends PaginatedDto {
  @ApiProperty({ type: [AdminUserRoomDto] })
  items: AdminUserRoomDto[];
}
