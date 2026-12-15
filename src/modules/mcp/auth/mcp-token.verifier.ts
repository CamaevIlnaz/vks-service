import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { McpTokenVerifier as TokenVerifier } from '@nestjs/mcp';
import { UserStatus } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import { sha256 } from '../common/mcp-crypto.js';
import { ACCESS_TOKEN_PREFIX } from '../common/mcp-scopes.js';

@Injectable()
export class McpTokenVerifier implements TokenVerifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async verifyAccessToken(token: string): Promise<AuthInfo | null> {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) {
      return null;
    }

    const row = await this.prisma.mcpAccessToken.findUnique({
      where: { tokenHash: sha256(token) },
      include: { client: true, user: true, grant: true },
    });
    const now = new Date();
    const resource = this.configService.getOrThrow<string>('mcp.resource');

    if (
      !row ||
      row.revokedAt ||
      row.expiresAt <= now ||
      row.grant.revokedAt ||
      row.grant.expiresAt <= now ||
      row.client.revokedAt ||
      row.user.status !== UserStatus.ACTIVE ||
      row.resource !== resource
    ) {
      return null;
    }

    await this.prisma.mcpAccessToken.updateMany({
      where: {
        id: row.id,
        lastUsedAt: { lt: new Date(now.getTime() - 60_000) },
      },
      data: { lastUsedAt: now },
    });

    return {
      token,
      clientId: row.clientId,
      scopes: row.scopes.split(' ').filter(Boolean),
      expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
      resource: new URL(resource),
      extra: { userId: row.userId, clientName: row.client.name },
    };
  }
}
