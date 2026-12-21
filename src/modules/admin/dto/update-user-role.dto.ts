import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { UserRole } from '../../../generated/prisma/client.js';

export class UpdateUserRoleDto {
  @ApiProperty({
    enum: UserRole,
    enumName: 'UserRole',
    example: UserRole.ADMIN,
  })
  @IsEnum(UserRole)
  role: UserRole;
}
