import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { trimString } from '../../rooms/dto/create-room.dto.js';
import { RECORDING_TITLE_MAX_LENGTH } from '../recording.constants.js';

export class UpdateRecordingDto {
  @ApiProperty({
    example: 'Планёрка, итоги',
    maxLength: RECORDING_TITLE_MAX_LENGTH,
  })
  @Transform(trimString)
  @IsString()
  @IsNotEmpty({ message: 'Название записи обязательно' })
  @MaxLength(RECORDING_TITLE_MAX_LENGTH)
  title: string;
}
