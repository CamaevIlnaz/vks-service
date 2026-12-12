import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPayloadTooLargeResponse,
  ApiProduces,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { CreateRecordingShareDto } from './dto/create-recording-share.dto.js';
import { CreateRecordingDto } from './dto/create-recording.dto.js';
import { RecordingListQueryDto } from './dto/recording-list-query.dto.js';
import {
  RecordingShareDto,
  RecordingShareListDto,
} from './dto/recording-share.dto.js';
import { RecordingAudioTrackListDto } from './dto/recording-audio-track.dto.js';
import {
  RecordingTranscriptDto,
  RecordingTranscriptionStatusDto,
} from './dto/recording-transcript.dto.js';
import { RecordingDto, RecordingListDto } from './dto/recording.dto.js';
import { UpdateRecordingDto } from './dto/update-recording.dto.js';
import { UploadRecordingQueryDto } from './dto/upload-recording-query.dto.js';
import { oneHeader, parseContentLength } from './recording-file.js';
import { requestStream } from './recording-upload.js';
import { RecordingAudioService } from './recording-audio.service.js';
import { RecordingTranscriptionService } from './recording-transcription.service.js';
import { RecordingsService } from './recordings.service.js';

const UNAUTHORIZED = 'Нет или недействителен access token';
const NOT_FOUND = 'Запись не найдена или нет доступа';
const SHARE_HINT =
  'Делиться записью может только создатель или владелец комнаты';

@ApiTags('recordings')
@ApiBearerAuth()
@Controller('recordings')
export class RecordingsController {
  constructor(
    private readonly recordingsService: RecordingsService,
    private readonly audio: RecordingAudioService,
    private readonly transcription: RecordingTranscriptionService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Доступные записи',
    description:
      'Записи, которые пользователь создал, записи комнат, которыми он владеет, и записи, которыми с ним поделились. ' +
      'Гостю архив недоступен. Удалённые записи и записи удалённых комнат скрыты. Сортировка: сначала новые.',
  })
  @ApiOkResponse({ type: RecordingListDto })
  @ApiBadRequestResponse({
    description: 'Некорректные фильтры, период или cursor',
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: RecordingListQueryDto,
  ): Promise<RecordingListDto> {
    return this.recordingsService.list(user.id, query);
  }

  @Post()
  @ApiOperation({
    summary: 'Создать запись или запустить серверную запись',
    description:
      'Создатель берётся из access token. Запись может создать авторизованный пользователь, которому сейчас можно войти в комнату: ' +
      'в открытую — любой, в закрытую — владелец и участники. Гость создать запись не может. ' +
      'Без source или с source=CLIENT статус будет UPLOADING: файл потом загружается через PUT. ' +
      'source=LIVEKIT_EGRESS запускает Room Composite Egress активной конференции этой комнаты. ' +
      'Медиакомната называется id конференции. Повторный запуск, пока запись не завершена, отвечает 409.',
  })
  @ApiCreatedResponse({ type: RecordingDto })
  @ApiBadRequestResponse({
    description: 'Пустое название или формат не video/webm и не video/mp4',
  })
  @ApiNotFoundResponse({
    description:
      'Комната не найдена, удалена или в закрытую комнату нет допуска',
  })
  @ApiGoneResponse({
    description: 'Комната завершена или срок действия временной комнаты истёк',
  })
  @ApiConflictResponse({
    description:
      'В комнате нет активной конференции, медиакомната не найдена или запись уже идёт',
  })
  @ApiServiceUnavailableResponse({
    description: 'LiveKit или Egress временно недоступны',
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateRecordingDto,
  ): Promise<RecordingDto> {
    return this.recordingsService.create(user.id, dto);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Информация о записи',
    description:
      'Ссылка на запись имеет вид `/recordings/:id`. Нужны авторизация и право просмотра: ' +
      'создатель, владелец комнаты или действующий доступ из recording_shares. ' +
      'Доступ к записи не открывает комнату.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingDto })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  getOne(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingDto> {
    return this.recordingsService.getOne(user.id, id);
  }

  @Get(':id/audio-tracks')
  @ApiOperation({
    summary: 'Аудиодорожки микрофонов записи',
    description:
      'Те же права, что и у самой записи. Дорожки не включают звук демонстрации экрана. ' +
      'Время начала и длительность берутся из метаданных Egress и могут отличаться от общего MP4.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingAudioTrackListDto })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  async audioTracks(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingAudioTrackListDto> {
    await this.recordingsService.getOne(user.id, id);

    return this.audio.list(id);
  }

  @Post(':id/transcribe')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Запустить транскрипцию аудиодорожек',
    description:
      'Создатель записи или владелец комнаты. В очередь попадают дорожки со статусом READY. ' +
      'Распознавание выполняет отдельный сервис, этот запрос его не ждёт. ' +
      'Повторный вызов, пока задача ждёт или выполняется, не создаёт вторую. ' +
      'Если готовых дорожек нет, задача сразу завершается без сегментов.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiAcceptedResponse({ type: RecordingTranscriptionStatusDto })
  @ApiForbiddenResponse({
    description:
      'Запустить транскрипцию может только создатель записи или владелец комнаты',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  transcribe(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingTranscriptionStatusDto> {
    return this.transcription.request(user.id, id);
  }

  @Get(':id/transcription-status')
  @ApiOperation({
    summary: 'Статус транскрипции',
    description: 'Те же права, что у просмотра записи.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingTranscriptionStatusDto })
  @ApiNotFoundResponse({
    description: `${NOT_FOUND}, либо транскрипция ещё не запускалась`,
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  transcriptionStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingTranscriptionStatusDto> {
    return this.transcription.status(user.id, id);
  }

  @Get(':id/transcript')
  @ApiOperation({
    summary: 'Текст транскрипции',
    description:
      'Те же права, что у просмотра записи. Реплики всех участников стоят на одной шкале MP4 и отсортированы по началу. ' +
      'Имя берётся из conference_participants. Повторный запрос не запускает распознавание.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingTranscriptDto })
  @ApiNotFoundResponse({
    description: `${NOT_FOUND}, либо транскрипция ещё не запускалась`,
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  transcript(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingTranscriptDto> {
    return this.transcription.transcript(user.id, id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Изменить название записи',
    description: 'Только создатель записи или владелец комнаты.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingDto })
  @ApiBadRequestResponse({ description: 'Пустое или слишком длинное название' })
  @ApiForbiddenResponse({
    description: 'Менять запись может только создатель или владелец комнаты',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateRecordingDto,
  ): Promise<RecordingDto> {
    return this.recordingsService.update(user.id, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Логически удалить запись',
    description:
      'Только создатель или владелец комнаты. Доступы отзываются сразу. ' +
      'Файл удаляется из хранилища; если это не удалось, повторная очистка выполняется позже.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiNoContentResponse({ description: 'Запись удалена' })
  @ApiForbiddenResponse({
    description: 'Удалять запись может только создатель или владелец комнаты',
  })
  @ApiConflictResponse({
    description: 'Нельзя удалить запись, пока загружается файл',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  remove(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    return this.recordingsService.remove(user.id, id);
  }

  @Post(':id/stop')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Остановить серверную запись',
    description:
      'Только создатель записи или владелец комнаты. Вызывает stopEgress и переводит запись в завершение. ' +
      'MP4 ещё может дописываться: READY ставится после проверки файла, обычно по webhook. ' +
      'Повторный вызов безопасен. Клиентскую загрузку этим методом остановить нельзя.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingDto })
  @ApiForbiddenResponse({
    description:
      'Остановить запись может только создатель или владелец комнаты',
  })
  @ApiConflictResponse({
    description: 'Это клиентская запись, её останавливают завершением загрузки',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  stop(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingDto> {
    return this.recordingsService.stop(user.id, id);
  }

  @Put(':id/file')
  @ApiConsumes('video/webm', 'video/mp4')
  @ApiOperation({
    summary: 'Загрузить готовый файл записи',
    description:
      'Тело запроса — сам файл, без multipart и без буферизации целиком в память. ' +
      'Content-Type должен совпадать с mimeType, указанным при создании; параметр codecs допустим. ' +
      'Статус READY ставится только после сохранения и проверки сигнатуры WebM или MP4. ' +
      'Лимит размера задаётся RECORDING_MAX_BYTES, по умолчанию 1 ГБ. Загружает только создатель записи.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiBody({
    schema: { type: 'string', format: 'binary' },
    description: 'Байты WebM или MP4',
  })
  @ApiOkResponse({ type: RecordingDto })
  @ApiBadRequestResponse({
    description:
      'Пустой файл, обрыв загрузки, чужой Content-Type или содержимое не похоже на заявленный формат',
  })
  @ApiForbiddenResponse({
    description: 'Загружать файл может только создатель записи',
  })
  @ApiConflictResponse({
    description: 'Файл уже обработан или загрузка уже выполняется',
  })
  @ApiPayloadTooLargeResponse({ description: 'Файл больше лимита сервера' })
  @ApiResponse({
    status: 415,
    description: 'Content-Type не video/webm и не video/mp4',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  async upload(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: UploadRecordingQueryDto,
    @Req() request: FastifyRequest,
  ): Promise<RecordingDto> {
    const socket = request.raw.socket as
      { setTimeout?: (ms: number) => void } | null | undefined;

    if (typeof socket?.setTimeout === 'function') {
      socket.setTimeout(0);
    }
    let source: ReturnType<typeof requestStream> | undefined;

    try {
      source = requestStream(request);

      return await this.recordingsService.upload(
        user.id,
        id,
        source,
        oneHeader(request.headers['content-type']),
        parseContentLength(oneHeader(request.headers['content-length'])),
        query.duration,
      );
    } catch (error) {
      if (source && !source.destroyed) {
        source.destroy();
      }

      throw error;
    }
  }

  @Get(':id/play')
  @ApiProduces('video/webm', 'video/mp4')
  @ApiOperation({
    summary: 'Воспроизвести запись',
    description:
      'Поток с поддержкой HTTP Range. Файл не лежит в публичной статике. ' +
      'Право проверяется на каждый запрос: создатель, владелец комнаты или неистёкший доступ.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiHeader({
    name: 'Range',
    required: false,
    description:
      'Один диапазон байтов, например bytes=0-1023. Без заголовка отдаётся весь файл',
  })
  @ApiOkResponse({
    description: 'Весь файл',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiResponse({
    status: 206,
    description: 'Фрагмент файла',
    headers: {
      'Content-Range': {
        schema: { type: 'string', example: 'bytes 0-1023/1048576' },
      },
    },
  })
  @ApiResponse({
    status: 416,
    description: 'Диапазон не может быть удовлетворён',
  })
  @ApiConflictResponse({
    description: 'Запись ещё загружается или файл недоступен',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  play(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('range') range: string | string[] | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    return this.sendFile(user.id, id, range, 'inline', reply);
  }

  @Get(':id/download')
  @ApiProduces('video/webm', 'video/mp4')
  @ApiOperation({
    summary: 'Скачать запись',
    description:
      'Те же права и тот же поток, что у воспроизведения. Content-Disposition — attachment. ' +
      'Имя файла в заголовке строится из названия записи и не используется как путь на диске.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiHeader({
    name: 'Range',
    required: false,
    description: 'Один диапазон байтов, например bytes=0-1023',
  })
  @ApiOkResponse({
    description: 'Весь файл',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiResponse({ status: 206, description: 'Фрагмент файла' })
  @ApiResponse({
    status: 416,
    description: 'Диапазон не может быть удовлетворён',
  })
  @ApiConflictResponse({
    description: 'Запись ещё загружается или файл недоступен',
  })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  download(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('range') range: string | string[] | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    return this.sendFile(user.id, id, range, 'attachment', reply);
  }

  @Get(':id/shares')
  @ApiOperation({
    summary: 'Кому выдан доступ к записи',
    description:
      'Только создатель или владелец комнаты. Истёкшие доступы не возвращаются. ' +
      'Создатель и владелец комнаты в список не входят: их доступ следует из роли.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiOkResponse({ type: RecordingShareListDto })
  @ApiForbiddenResponse({ description: SHARE_HINT })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  listShares(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<RecordingShareListDto> {
    return this.recordingsService.listShares(user.id, id);
  }

  @Post(':id/shares')
  @ApiOperation({
    summary: 'Предоставить доступ к записи',
    description:
      'Только создатель или владелец комнаты, по userId. ' +
      'Доступ позволяет смотреть и скачивать запись и не добавляет пользователя в комнату. ' +
      'Повторная выдача действующего доступа отвечает 409. Истёкший доступ можно выдать снова.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiCreatedResponse({ type: RecordingShareDto })
  @ApiBadRequestResponse({
    description:
      'Некорректный userId, дата в прошлом или пользователь заблокирован',
  })
  @ApiForbiddenResponse({ description: SHARE_HINT })
  @ApiConflictResponse({
    description: 'Пользователь уже имеет доступ к записи',
  })
  @ApiNotFoundResponse({
    description: `${NOT_FOUND}, либо пользователь не найден`,
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  share(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CreateRecordingShareDto,
  ): Promise<RecordingShareDto> {
    return this.recordingsService.share(user.id, id, dto);
  }

  @Delete(':id/shares/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Отозвать доступ к записи',
    description:
      'Только создатель или владелец комнаты. Комнату это не меняет.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'id записи' })
  @ApiParam({ name: 'userId', description: 'id пользователя', example: 2 })
  @ApiNoContentResponse({ description: 'Доступ отозван' })
  @ApiForbiddenResponse({ description: SHARE_HINT })
  @ApiNotFoundResponse({
    description: `${NOT_FOUND}, либо доступ этому пользователю не выдавался`,
  })
  @ApiUnauthorizedResponse({ description: UNAUTHORIZED })
  revoke(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseIntPipe()) targetUserId: number,
  ): Promise<void> {
    return this.recordingsService.revoke(user.id, id, targetUserId);
  }

  private async sendFile(
    userId: number,
    id: string,
    range: string | string[] | undefined,
    disposition: 'inline' | 'attachment',
    reply: FastifyReply,
  ): Promise<void> {
    const opened = await this.recordingsService.open(
      userId,
      id,
      oneHeader(range),
      disposition,
    );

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
