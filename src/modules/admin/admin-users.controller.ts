import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AdminUsersService } from './admin-users.service.js';
import { AdminUserListQueryDto } from './dto/admin-user-list-query.dto.js';
import { AdminUserDto, AdminUserListDto } from './dto/admin-user.dto.js';
import { UpdateUserRoleDto } from './dto/update-user-role.dto.js';
import { AdminGuard } from './guards/admin.guard.js';

const UNAUTHORIZED = 'Нет или недействителен access token';
const FORBIDDEN = 'Недостаточно прав';

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard)
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly adminUsersService: AdminUsersService) {}

  @Get()
  @ApiOperation({
    summary: 'Список пользователей',
    description:
      'Поиск по имени и email, фильтры по роли и статусу, пагинация. Пароли и токены не возвращаются.',
  })
  @ApiOkResponse({ type: AdminUserListDto })
  @ApiBadRequestResponse({
    description: 'Некорректные параметры поиска, фильтрации или пагинации',
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  list(@Query() query: AdminUserListQueryDto): Promise<AdminUserListDto> {
    return this.adminUsersService.list(query);
  }

  @Patch(':id/role')
  @ApiOperation({
    summary: 'Назначить или снять роль администратора',
    description:
      'Нельзя изменить собственную роль и нельзя снять права с последнего администратора. Проверки выполняются в транзакции с блокировкой строк.',
  })
  @ApiParam({ name: 'id', description: 'id пользователя', example: 2 })
  @ApiOkResponse({ type: AdminUserDto })
  @ApiBadRequestResponse({ description: 'Некорректная роль или id' })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  @ApiForbiddenResponse({
    description: `${FORBIDDEN} или попытка изменить собственную роль`,
  })
  @ApiNotFoundResponse({ description: 'Пользователь не найден' })
  @ApiConflictResponse({
    description: 'Нельзя снять права с последнего администратора',
  })
  updateRole(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateUserRoleDto,
  ): Promise<AdminUserDto> {
    return this.adminUsersService.updateRole(user.id, id, dto.role);
  }
}
