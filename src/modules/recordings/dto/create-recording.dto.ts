import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Validate,
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { trimString } from '../../rooms/dto/create-room.dto.js';
import {
  RECORDING_MIME_TYPES,
  RECORDING_SOURCES,
  RECORDING_TITLE_MAX_LENGTH,
  type RecordingMimeType,
  type RecordingSourceName,
} from '../recording.constants.js';

@ValidatorConstraint({ name: 'recordingMimeType', async: false })
class RecordingMimeTypeConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    const source = (args.object as CreateRecordingDto).source ?? 'CLIENT';

    if (source === 'LIVEKIT_EGRESS') {
      return value === undefined || value === null || value === 'video/mp4';
    }

    return value === 'video/webm' || value === 'video/mp4';
  }

  defaultMessage(args: ValidationArguments): string {
    const source = (args.object as CreateRecordingDto).source;

    return source === 'LIVEKIT_EGRESS'
      ? 'Серверная запись сохраняется в video/mp4'
      : 'mimeType должен быть video/webm или video/mp4';
  }
}

export class CreateRecordingDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Комната, к которой относится запись',
  })
  @IsUUID('all', { message: 'roomId должен быть UUID' })
  roomId: string;

  @ApiProperty({
    example: 'Планёрка 6 марта',
    maxLength: RECORDING_TITLE_MAX_LENGTH,
  })
  @Transform(trimString)
  @IsString()
  @IsNotEmpty({ message: 'Название записи обязательно' })
  @MaxLength(RECORDING_TITLE_MAX_LENGTH)
  title: string;

  @ApiPropertyOptional({
    enum: RECORDING_SOURCES,
    default: 'CLIENT',
    description:
      'CLIENT оставляет загрузку файла браузеру. LIVEKIT_EGRESS запускает Room Composite Egress активной конференции и сам сохраняет MP4',
  })
  @IsOptional()
  @IsIn(RECORDING_SOURCES, {
    message: 'source должен быть CLIENT или LIVEKIT_EGRESS',
  })
  source?: RecordingSourceName;

  @ApiPropertyOptional({
    enum: RECORDING_MIME_TYPES,
    example: 'video/webm',
    description:
      'Для клиентской записи формат MediaRecorder обязателен. Для серверной записи поле можно не передавать: файл будет video/mp4',
  })
  @Validate(RecordingMimeTypeConstraint)
  mimeType?: RecordingMimeType;
}
