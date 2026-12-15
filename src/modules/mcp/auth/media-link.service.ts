import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service.js';
import {
  RecordingsService,
  type OpenedRecording,
} from '../../recordings/recordings.service.js';
import { randomToken, sha256 } from '../common/mcp-crypto.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

@Injectable()
export class MediaLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly recordings: RecordingsService,
  ) {}

  async issue(
    userId: number,
    recordingId: string,
    disposition: 'inline' | 'attachment',
  ) {
    const recording = await this.recordings.getOne(userId, recordingId);

    if (!recording.canDownload) {
      throw new ConflictException('Файл записи ещё не готов');
    }

    const token = randomToken();
    const expiresAt = new Date(
      Date.now() +
        this.configService.getOrThrow<number>('mcp.mediaLinkTtlSeconds') * 1000,
    );

    await this.prisma.mcpMediaLink.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    await this.prisma.mcpMediaLink.create({
      data: {
        tokenHash: sha256(token),
        userId,
        recordingId,
        disposition,
        expiresAt,
      },
    });

    return {
      recordingId,
      disposition,
      expiresAt: expiresAt.toISOString(),
      url: `${this.configService.getOrThrow<string>('mcp.origin')}/recording-links/${token}`,
    };
  }

  async open(
    token: string,
    rangeHeader: string | undefined,
  ): Promise<OpenedRecording> {
    if (!TOKEN_PATTERN.test(token)) {
      throw new NotFoundException('Ссылка не найдена');
    }

    const row = await this.prisma.mcpMediaLink.findUnique({
      where: { tokenHash: sha256(token) },
    });

    if (!row || row.expiresAt <= new Date()) {
      throw new NotFoundException('Ссылка не найдена');
    }

    if (row.disposition !== 'inline' && row.disposition !== 'attachment') {
      throw new NotFoundException('Ссылка не найдена');
    }

    return this.recordings.open(
      row.userId,
      row.recordingId,
      rangeHeader,
      row.disposition,
    );
  }
}
