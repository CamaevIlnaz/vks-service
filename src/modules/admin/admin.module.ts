import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { RoomsModule } from '../rooms/rooms.module.js';
import { UsersModule } from '../users/users.module.js';
import { AdminUserRoomsController } from './admin-user-rooms.controller.js';
import { AdminUserRoomsService } from './admin-user-rooms.service.js';
import { AdminUsersController } from './admin-users.controller.js';
import { AdminUsersService } from './admin-users.service.js';
import { AdminGuard } from './guards/admin.guard.js';

@Module({
  imports: [PrismaModule, UsersModule, RoomsModule],
  controllers: [AdminUsersController, AdminUserRoomsController],
  providers: [AdminUsersService, AdminUserRoomsService, AdminGuard],
})
export class AdminModule {}
