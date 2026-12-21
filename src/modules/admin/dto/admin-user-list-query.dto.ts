import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto.js';
import { UserRole, UserStatus } from '../../../generated/prisma/client.js';
import { trimString } from '../../rooms/dto/create-room.dto.js';

export class AdminUserListQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Часть имени или email, без учёта регистра',
    example: 'мария',
    maxLength: 200,
  })
  @Transform(trimString)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ enum: UserRole, enumName: 'UserRole' })
  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @ApiPropertyOptional({ enum: UserStatus, enumName: 'UserStatus' })
  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;
}
