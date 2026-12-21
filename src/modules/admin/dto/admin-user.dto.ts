import { ApiProperty } from '@nestjs/swagger';
import { PaginatedDto } from '../../../common/dto/paginated.dto.js';
import { User } from '../../../generated/prisma/client.js';
import { UserDto } from '../../users/dto/user.dto.js';

export class AdminUserDto extends UserDto {
  @ApiProperty({
    example: 3,
    description: 'Количество неудалённых комнат, которыми владеет пользователь',
  })
  roomCount: number;

  @ApiProperty({
    example: 5,
    description: 'Количество неудалённых документов, созданных пользователем',
  })
  documentCount: number;

  static fromAdminEntity(
    user: User,
    counts: { roomCount: number; documentCount: number },
  ): AdminUserDto {
    return {
      ...UserDto.fromEntity(user),
      roomCount: counts.roomCount,
      documentCount: counts.documentCount,
    };
  }
}

export class AdminUserListDto extends PaginatedDto {
  @ApiProperty({ type: [AdminUserDto] })
  items: AdminUserDto[];
}
