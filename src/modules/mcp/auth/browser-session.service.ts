import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac } from 'node:crypto';
import type { CookieSerializeOptions } from '@fastify/cookie';
import { safeEqual } from '../common/mcp-crypto.js';
import { MCP_BROWSER_COOKIE } from '../common/mcp-scopes.js';

@Injectable()
export class BrowserSessionService {
  constructor(private readonly configService: ConfigService) {}

  get cookieName(): string {
    return MCP_BROWSER_COOKIE;
  }

  issue(userId: number): string {
    const exp =
      Math.floor(Date.now() / 1000) +
      this.configService.getOrThrow<number>('mcp.browserTtlSeconds');
    const payload = Buffer.from(
      JSON.stringify({ userId, exp }),
      'utf8',
    ).toString('base64url');
    const signature = createHmac('sha256', this.key())
      .update(payload)
      .digest('base64url');

    return `${payload}.${signature}`;
  }

  read(token: string | undefined): number | null {
    if (!token) {
      return null;
    }

    const [payload, signature, extra] = token.split('.');

    if (!payload || !signature || extra !== undefined) {
      return null;
    }

    const expected = createHmac('sha256', this.key())
      .update(payload)
      .digest('base64url');

    if (!safeEqual(expected, signature)) {
      return null;
    }

    try {
      const parsed = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as { userId?: unknown; exp?: unknown };

      if (
        typeof parsed.userId !== 'number' ||
        !Number.isInteger(parsed.userId) ||
        parsed.userId < 1 ||
        typeof parsed.exp !== 'number' ||
        parsed.exp * 1000 <= Date.now()
      ) {
        return null;
      }

      return parsed.userId;
    } catch {
      return null;
    }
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

  private key(): string {
    return createHash('sha256')
      .update(
        `mcp-browser\0${this.configService.getOrThrow<string>('auth.jwtAccessSecret')}`,
      )
      .digest('hex');
  }
}
