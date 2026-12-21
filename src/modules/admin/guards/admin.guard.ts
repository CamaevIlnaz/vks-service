import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { UserRole } from '../../../generated/prisma/client.js';
import type { AuthenticatedRequest } from '../../auth/auth.types.js';

/** Допускает только аутентифицированного пользователя с ролью ADMIN. */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    if (!request.user) {
      throw new UnauthorizedException('Требуется access token');
    }

    if (request.user.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Недостаточно прав');
    }

    return true;
  }
}
