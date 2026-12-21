import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AdminUserListQueryDto } from './dto/admin-user-list-query.dto.js';
import { AdminUserDto, AdminUserListDto } from './dto/admin-user.dto.js';

const userCountsInclude = {
  _count: {
    select: {
      rooms: { where: { deletedAt: null } },
      roomDocuments: { where: { deletedAt: null } },
    },
  },
} satisfies Prisma.UserInclude;

@Injectable()
export class AdminUsersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: AdminUserListQueryDto): Promise<AdminUserListDto> {
    const where = this.listWhere(query);
    const [total, users] = await this.prisma.$transaction([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        include: userCountsInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: query.limit,
      }),
    ]);

    return {
      items: users.map((user) =>
        AdminUserDto.fromAdminEntity(user, {
          roomCount: user._count.rooms,
          documentCount: user._count.roomDocuments,
        }),
      ),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async updateRole(
    actorId: number,
    targetId: number,
    role: UserRole,
  ): Promise<AdminUserDto> {
    if (actorId === targetId) {
      throw new ForbiddenException('Нельзя изменить собственную роль');
    }

    const user = await this.prisma.$transaction(async (tx) => {
      // Блокируем администраторов, актора и цель в порядке id, чтобы параллельные
      // смены ролей не сняли права с последнего администратора и не дали deadlock.
      await tx.$queryRaw`
        SELECT id FROM "User"
        WHERE role = 'ADMIN'::"UserRole"
           OR id = ${actorId}
           OR id = ${targetId}
        ORDER BY id
        FOR UPDATE
      `;

      const actor = await tx.user.findUnique({ where: { id: actorId } });

      if (!actor || actor.role !== UserRole.ADMIN) {
        throw new ForbiddenException('Недостаточно прав');
      }

      const target = await tx.user.findUnique({
        where: { id: targetId },
        include: userCountsInclude,
      });

      if (!target) {
        throw new NotFoundException('Пользователь не найден');
      }

      if (target.role === role) {
        return target;
      }

      if (target.role === UserRole.ADMIN && role !== UserRole.ADMIN) {
        const adminCount = await tx.user.count({
          where: { role: UserRole.ADMIN },
        });

        if (adminCount <= 1) {
          throw new ConflictException(
            'Нельзя снять права с последнего администратора',
          );
        }
      }

      return tx.user.update({
        where: { id: targetId },
        data: { role },
        include: userCountsInclude,
      });
    });

    return AdminUserDto.fromAdminEntity(user, {
      roomCount: user._count.rooms,
      documentCount: user._count.roomDocuments,
    });
  }

  private listWhere(query: AdminUserListQueryDto): Prisma.UserWhereInput {
    const where: Prisma.UserWhereInput = {};

    if (query.role) {
      where.role = query.role;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    return where;
  }
}
