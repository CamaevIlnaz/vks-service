import { UnauthorizedException } from '@nestjs/common';
import type { McpContext } from '@nestjs/mcp';

export interface McpActor {
  userId: number;
  clientId: string;
  clientName: string;
  scopes: string[];
}

export function mcpActor(ctx: McpContext): McpActor {
  const extra = ctx.authInfo?.extra as
    { userId?: unknown; clientName?: unknown } | undefined;
  const userId = extra?.userId;
  const clientId = ctx.authInfo?.clientId;

  if (
    !ctx.authInfo ||
    typeof userId !== 'number' ||
    !Number.isInteger(userId) ||
    userId < 1 ||
    !clientId
  ) {
    throw new UnauthorizedException('Требуется access token');
  }

  return {
    userId,
    clientId,
    clientName:
      typeof extra?.clientName === 'string' ? extra.clientName : clientId,
    scopes: ctx.authInfo.scopes,
  };
}
