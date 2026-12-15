import {
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { Public } from '../../auth/decorators/public.decorator.js';
import { oneHeader } from '../../recordings/recording-file.js';
import { MediaLinkService } from './media-link.service.js';

@ApiTags('mcp')
@Public()
@Controller('recording-links')
export class MediaLinkController {
  constructor(private readonly links: MediaLinkService) {}

  @Get(':token')
  @ApiProduces('video/webm', 'video/mp4')
  @ApiOperation({
    summary: 'Поток записи по короткой ссылке MCP',
    description:
      'Ссылка выдаётся инструментом get_recording_link и живёт ограниченное время. ' +
      'Право на запись проверяется заново. Файл не вкладывается в ответ MCP.',
  })
  async open(
    @Param('token') token: string,
    @Headers('range') range: string | string[] | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const opened = await this.links.open(token, oneHeader(range));

    if (opened.kind === 'unsatisfiable') {
      await reply
        .status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
        .header('Accept-Ranges', 'bytes')
        .header('Content-Range', `bytes */${opened.fileSize}`)
        .send({
          statusCode: HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
          message: 'Диапазон не может быть удовлетворён',
        });
      return;
    }

    reply.status(opened.statusCode);

    for (const [name, value] of Object.entries(opened.headers)) {
      reply.header(name, value);
    }

    await reply.send(opened.stream);
  }
}
