import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  IsAfterInstant,
  IsMeetingInstant,
} from '../../meetings/meeting-time.js';
import {
  RECORDING_SCOPES,
  type RecordingScope,
} from '../recording.constants.js';

export class RecordingListQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Оставить записи только этой комнаты',
  })
  @IsOptional()
  @IsUUID('all', { message: 'roomId должен быть UUID' })
  roomId?: string;

  @ApiPropertyOptional({
    enum: RECORDING_SCOPES,
    default: 'all',
    description:
      'mine — созданные мной, shared — которыми поделились, all — мои, записи моих комнат и выданные мне',
  })
  @IsOptional()
  @IsIn(RECORDING_SCOPES, {
    message: 'scope должен быть mine, shared или all',
  })
  scope: RecordingScope = 'all';

  @ApiPropertyOptional({
    description: 'Поиск по названию, без учёта регистра',
    example: 'планёрка',
    maxLength: 200,
  })
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') {
      return value;
    }

    const trimmed = value.trim();

    return trimmed.length === 0 ? undefined : trimmed;
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    example: '2027-03-01T00:00:00Z',
    description:
      'Нижняя граница createdAt, ISO 8601 с часовым поясом, включительно. В query символ + кодируется как %2B',
  })
  @IsOptional()
  @IsMeetingInstant()
  from?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    example: '2027-04-01T00:00:00Z',
    description:
      'Верхняя граница createdAt, ISO 8601 с часовым поясом, не включая саму границу. to должен быть позже from',
  })
  @IsOptional()
  @IsMeetingInstant()
  @IsAfterInstant('from', 'to должен быть позже from')
  to?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20, example: 20 })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @ApiPropertyOptional({
    description:
      'Курсор следующей страницы из поля nextCursor предыдущего ответа. Сортировка: сначала новые',
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;
}
