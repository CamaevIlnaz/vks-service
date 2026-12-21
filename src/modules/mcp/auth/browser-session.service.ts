import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieSerializeOptions } from '@fastify/cookie';
import { UserStatus } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import { randomToken, sha256 } from '../common/mcp-crypto.js';
import { MCP_BROWSER_COOKIE } from '../common/mcp-scopes.js';

@Injectable()
export class BrowserSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  get cookieName(): string {
    return MCP_BROWSER_COOKIE;
  }

  async issue(userId: number): Promise<string> {
    const token = randomToken();
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() +
        this.configService.getOrThrow<number>('mcp.browserTtlSeconds') * 1000,
    );

    await this.prisma.mcpBrowserSession.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    await this.prisma.mcpBrowserSession.create({
      data: {
        tokenHash: sha256(token),
        userId,
        expiresAt,
      },
    });

    return token;
  }

  async read(token: string | undefined): Promise<number | null> {
    if (!token) {
      return null;
    }

    const session = await this.prisma.mcpBrowserSession.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: true },
    });
    const now = new Date();

    if (
      !session ||
      session.revokedAt ||
      session.expiresAt <= now ||
      session.user.status !== UserStatus.ACTIVE
    ) {
      return null;
    }

    return session.userId;
  }

  cookieOptions(): CookieSerializeOptions {
    const origin = this.configService.getOrThrow<string>('mcp.origin');

    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: origin.startsWith('https://'),
      path: '/',
      maxAge: this.configService.getOrThrow<number>('mcp.browserTtlSeconds'),
    };
  }
}
