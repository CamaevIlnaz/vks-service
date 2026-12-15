import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { McpActionStatus } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../prisma/prisma.service.js';
import type { McpActor } from '../common/mcp-actor.js';
import { hashPayload } from '../common/mcp-crypto.js';
import { CONFIRMATION_MESSAGE } from '../common/mcp-scopes.js';

export interface ConfirmationRequired {
  status: 'confirmation_required';
  confirmationId: string;
  confirmUrl: string;
  expiresAt: string;
  summary: string;
  message: string;
}

@Injectable()
export class ConfirmationService {
  private readonly logger = new Logger(ConfirmationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async guard<T>(input: {
    actor: McpActor;
    tool: string;
    payload: Record<string, unknown>;
    summary: string;
    confirmationId?: string;
    action: () => Promise<T>;
  }): Promise<T | ConfirmationRequired> {
    const payloadHash = hashPayload(input.payload);

    if (input.confirmationId) {
      await this.consume(
        input.confirmationId,
        input.actor,
        input.tool,
        payloadHash,
      );
      const result = await input.action();

      this.logger.log(
        `user=${input.actor.userId} client=${input.actor.clientId} tool=${input.tool} confirmation=${input.confirmationId} result=executed`,
      );

      return result;
    }

    return this.issue(input.actor, input.tool, payloadHash, input.summary);
  }

  async describe(id: string, userId: number) {
    const action = await this.findOwn(id, userId);

    return {
      id: action.id,
      summary: action.summary,
      status: action.status,
      expiresAt: action.expiresAt,
      tool: action.tool,
    };
  }

  async decide(
    id: string,
    userId: number,
    decision: 'approve' | 'reject',
  ): Promise<void> {
    const action = await this.findOwn(id, userId);

    if (action.expiresAt <= new Date()) {
      throw new BadRequestException('Срок подтверждения истёк');
    }

    if (action.status !== McpActionStatus.PENDING) {
      throw new BadRequestException('Запрос уже обработан');
    }

    const now = new Date();

    await this.prisma.mcpPendingAction.update({
      where: { id },
      data:
        decision === 'approve'
          ? { status: McpActionStatus.APPROVED, approvedAt: now }
          : { status: McpActionStatus.REJECTED },
    });
    this.logger.log(
      `user=${userId} client=${action.clientId} tool=${action.tool} confirmation=${id} result=${decision}`,
    );
  }

  private async issue(
    actor: McpActor,
    tool: string,
    payloadHash: string,
    summary: string,
  ): Promise<ConfirmationRequired> {
    const now = new Date();
    const existing = await this.prisma.mcpPendingAction.findFirst({
      where: {
        userId: actor.userId,
        clientId: actor.clientId,
        tool,
        payloadHash,
        status: McpActionStatus.PENDING,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });
    const expiresAt =
      existing?.expiresAt ??
      new Date(
        now.getTime() +
          this.configService.getOrThrow<number>('mcp.confirmationTtlSeconds') *
            1000,
      );
    const action =
      existing ??
      (await this.prisma.mcpPendingAction.create({
        data: {
          userId: actor.userId,
          clientId: actor.clientId,
          tool,
          payloadHash,
          summary: summary.slice(0, 500),
          expiresAt,
        },
      }));

    this.logger.log(
      `user=${actor.userId} client=${actor.clientId} tool=${tool} confirmation=${action.id} result=pending`,
    );

    return {
      status: 'confirmation_required',
      confirmationId: action.id,
      confirmUrl: `${this.configService.getOrThrow<string>('mcp.origin')}/oauth/confirm/${action.id}`,
      expiresAt: action.expiresAt.toISOString(),
      summary: action.summary,
      message: CONFIRMATION_MESSAGE,
    };
  }

  private async consume(
    id: string,
    actor: McpActor,
    tool: string,
    payloadHash: string,
  ): Promise<void> {
    const now = new Date();
    const updated = await this.prisma.mcpPendingAction.updateMany({
      where: {
        id,
        userId: actor.userId,
        clientId: actor.clientId,
        tool,
        payloadHash,
        status: McpActionStatus.APPROVED,
        expiresAt: { gt: now },
        usedAt: null,
      },
      data: { status: McpActionStatus.USED, usedAt: now },
    });

    if (updated.count !== 1) {
      throw new ForbiddenException(
        'Подтверждение не одобрено в интерфейсе, истекло или уже использовано',
      );
    }
  }

  private async findOwn(id: string, userId: number) {
    const action = await this.prisma.mcpPendingAction.findUnique({
      where: { id },
    });

    if (!action || action.userId !== userId) {
      throw new NotFoundException('Запрос не найден');
    }

    return action;
  }
}
