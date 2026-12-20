import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { Prisma, User, UserStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { MailService } from '../mail/mail.service.js';
import { UsersService } from '../users/users.service.js';
import { PASSWORD_RESET_TTL_SECONDS } from './auth.constants.js';
import type { ClientMeta, IssuedTokens } from './auth.types.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { SessionsService } from './sessions.service.js';
import { TokensService } from './tokens.service.js';

const ARGON2_OPTIONS = { type: argon2.argon2id } as const;

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private readonly appUrl: string;
  private readonly mailEnabled: boolean;
  private dummyPasswordHash: string;

  constructor(
    private readonly usersService: UsersService,
    private readonly sessionsService: SessionsService,
    private readonly tokensService: TokensService,
    private readonly prisma: PrismaService,
    private readonly mailService: MailService,
    configService: ConfigService,
  ) {
    this.appUrl = configService.getOrThrow<string>('mail.appUrl');
    this.mailEnabled = configService.get<boolean>('mail.enabled') !== false;
  }

  async onModuleInit(): Promise<void> {
    // Проверка пароля для несуществующего email, чтобы время ответа не выдавало наличие аккаунта.
    this.dummyPasswordHash = await argon2.hash(
      randomBytes(32).toString('hex'),
      ARGON2_OPTIONS,
    );
  }

  async register(dto: RegisterDto, meta: ClientMeta): Promise<IssuedTokens> {
    if (await this.usersService.findByEmail(dto.email)) {
      throw new ConflictException('Пользователь с таким email уже существует');
    }

    const passwordHash = await argon2.hash(dto.password, ARGON2_OPTIONS);

    let user: User;
    try {
      user = await this.usersService.create({
        email: dto.email,
        passwordHash,
        name: dto.name,
        // Подтверждение email пока не реализовано.
        emailVerifiedAt: new Date(),
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'Пользователь с таким email уже существует',
        );
      }
      throw error;
    }

    return this.startSession(user, meta);
  }

  async login(dto: LoginDto, meta: ClientMeta): Promise<IssuedTokens> {
    const user = await this.usersService.findByEmail(dto.email);
    const passwordValid = await argon2.verify(
      user?.passwordHash ?? this.dummyPasswordHash,
      dto.password,
    );

    if (!user || !passwordValid) {
      throw new UnauthorizedException('Неверный email или пароль');
    }

    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Учётная запись заблокирована');
    }

    return this.startSession(user, meta);
  }

  /** Открывает обычную сессию приложения для уже проверенного пользователя. */
  async issueSession(user: User, meta: ClientMeta): Promise<IssuedTokens> {
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Учётная запись заблокирована');
    }

    return this.startSession(user, meta);
  }

  /** Проверяет email и пароль существующей учётной записи и не открывает сессию приложения. */
  async verifyCredentials(email: string, password: string): Promise<User> {
    const user = await this.usersService.findByEmail(email);
    const passwordValid = await argon2.verify(
      user?.passwordHash ?? this.dummyPasswordHash,
      password,
    );

    if (!user || !passwordValid) {
      throw new UnauthorizedException('Неверный email или пароль');
    }

    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Учётная запись заблокирована');
    }

    return user;
  }

  async refresh(refreshToken: string, meta: ClientMeta): Promise<IssuedTokens> {
    const rotated = await this.sessionsService.rotate(refreshToken, meta);

    return this.issueTokens(
      rotated.user,
      rotated.sessionId,
      rotated.refreshToken,
    );
  }

  logout(refreshToken: string): Promise<void> {
    return this.sessionsService.revokeByRefreshToken(refreshToken);
  }

  logoutAll(userId: number): Promise<void> {
    return this.sessionsService.revokeAll(userId);
  }

  /**
   * Всегда завершается без тела, если письма не было.
   * Ошибка SMTP пробрасывается: на сервере видно, что письмо не ушло.
   */
  async requestPasswordReset(email: string): Promise<void> {
    if (!this.mailEnabled) {
      throw new ServiceUnavailableException(
        'Отправка почты временно отключена',
      );
    }

    const user = await this.usersService.findByEmail(email);

    if (!user || user.status !== UserStatus.ACTIVE) {
      return;
    }

    const { token, hash } = this.tokensService.createPasswordResetToken();
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      }),
      this.prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: hash,
          expiresAt: new Date(
            now.getTime() + PASSWORD_RESET_TTL_SECONDS * 1000,
          ),
        },
      }),
    ]);

    try {
      await this.mailService.sendPasswordReset(
        user.email,
        this.passwordResetUrl(token),
      );
    } catch (error) {
      await this.prisma.passwordResetToken
        .updateMany({
          where: { tokenHash: hash, usedAt: null },
          data: { usedAt: new Date() },
        })
        .catch(() => undefined);

      const reason =
        error instanceof Error ? error.message : 'неизвестная ошибка';
      this.logger.error(
        `Не удалось отправить письмо для сброса пароля: ${reason}`,
      );
      throw new InternalServerErrorException('Не удалось отправить письмо');
    }
  }

  async resetPassword(token: string, password: string): Promise<void> {
    const tokenHash = this.tokensService.hashPasswordResetToken(token);
    const now = new Date();
    const reset = tokenHash
      ? await this.prisma.passwordResetToken.findUnique({
          where: { tokenHash },
          include: { user: true },
        })
      : null;

    if (!reset || reset.usedAt || reset.expiresAt <= now) {
      throw new BadRequestException('Ссылка недействительна или устарела');
    }

    if (reset.user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Учётная запись заблокирована');
    }

    const passwordHash = await argon2.hash(password, ARGON2_OPTIONS);

    await this.prisma.$transaction(async (tx) => {
      const current = await tx.passwordResetToken.findUnique({
        where: { id: reset.id },
        include: { user: true },
      });

      if (!current || current.usedAt || current.expiresAt <= now) {
        throw new BadRequestException('Ссылка недействительна или устарела');
      }

      if (current.user.status !== UserStatus.ACTIVE) {
        throw new ForbiddenException('Учётная запись заблокирована');
      }

      const consumed = await tx.passwordResetToken.updateMany({
        where: { id: current.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });

      if (consumed.count !== 1) {
        throw new BadRequestException('Ссылка недействительна или устарела');
      }

      await tx.user.update({
        where: { id: current.userId },
        data: { passwordHash },
      });
      await tx.passwordResetToken.updateMany({
        where: { userId: current.userId, usedAt: null },
        data: { usedAt: now },
      });
    });

    await this.sessionsService.revokeAll(reset.userId);
  }

  private async startSession(
    user: User,
    meta: ClientMeta,
  ): Promise<IssuedTokens> {
    const { sessionId, refreshToken } = await this.sessionsService.create(
      user.id,
      meta,
    );

    return this.issueTokens(user, sessionId, refreshToken);
  }

  private passwordResetUrl(token: string): string {
    const url = new URL(this.appUrl);
    const prefix = url.pathname.replace(/\/$/, '');

    url.pathname = `${prefix}/reset-password`;
    url.search = '';
    url.hash = '';
    url.searchParams.set('token', token);

    return url.toString();
  }

  private async issueTokens(
    user: User,
    sessionId: string,
    refreshToken: string,
  ): Promise<IssuedTokens> {
    return {
      user,
      accessToken: await this.tokensService.signAccessToken(user.id, sessionId),
      refreshToken,
      csrfToken: this.tokensService.createCsrfToken(refreshToken),
    };
  }
}
