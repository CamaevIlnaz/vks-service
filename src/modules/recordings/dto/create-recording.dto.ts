import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';
import { trimString } from '../../rooms/dto/create-room.dto.js';
import {
  RECORDING_MIME_TYPES,
  RECORDING_TITLE_MAX_LENGTH,
  type RecordingMimeType,
} from '../recording.constants.js';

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

  @ApiProperty({
    enum: RECORDING_MIME_TYPES,
    example: 'video/webm',
    description:
      'Формат, который выбрал MediaRecorder. Файл при загрузке должен ему соответствовать',
  })
  @IsIn(RECORDING_MIME_TYPES, {
    message: 'mimeType должен быть video/webm или video/mp4',
  })
  mimeType: RecordingMimeType;
}
