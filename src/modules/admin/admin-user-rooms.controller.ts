import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto.js';
import { AdminUserRoomsService } from './admin-user-rooms.service.js';
import { AdminUserRoomListDto } from './dto/admin-user-room.dto.js';
import { AdminGuard } from './guards/admin.guard.js';

const UNAUTHORIZED = 'Нет или недействителен access token';
const FORBIDDEN = 'Недостаточно прав';

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard)
@Controller('admin/users')
export class AdminUserRoomsController {
  constructor(private readonly adminUserRoomsService: AdminUserRoomsService) {}

  @Get(':id/rooms')
  @ApiOperation({
    summary: 'Комнаты пользователя',
    description:
      'Комнаты, которыми пользователь владеет, и комнаты, в которые его добавили. Удалённые комнаты скрыты.',
  })
  @ApiParam({ name: 'id', description: 'id пользователя', example: 2 })
  @ApiOkResponse({ type: AdminUserRoomListDto })
  @ApiBadRequestResponse({
    description: 'Некорректный id или параметры пагинации',
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  @ApiForbiddenResponse({ description: FORBIDDEN })
  @ApiNotFoundResponse({ description: 'Пользователь не найден' })
  list(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: PaginationQueryDto,
  ): Promise<AdminUserRoomListDto> {
    return this.adminUserRoomsService.list(id, query);
  }
}
