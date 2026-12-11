import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, Max, Min } from 'class-validator';
import { RECORDING_DURATION_MAX_SECONDS } from '../recording.constants.js';

export class UploadRecordingQueryDto {
  @ApiProperty({
    example: 125,
    minimum: 0,
    maximum: RECORDING_DURATION_MAX_SECONDS,
    description:
      'Длительность в секундах. Её сообщает клиент после остановки MediaRecorder',
  })
  @Type(() => Number)
  @IsInt({ message: 'duration должен быть целым числом секунд' })
  @Min(0, { message: 'duration не может быть отрицательным' })
  @Max(RECORDING_DURATION_MAX_SECONDS, {
    message: `duration не может быть больше ${RECORDING_DURATION_MAX_SECONDS} секунд`,
  })
  duration: number;
}
