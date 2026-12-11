import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Min } from 'class-validator';
import { IsMeetingInstant } from '../../meetings/meeting-time.js';

export class CreateRecordingShareDto {
  @ApiProperty({
    example: 2,
    description:
      'Кому выдать доступ. Создатель и владелец комнаты уже его имеют',
  })
  @IsInt()
  @Min(1)
  userId: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    format: 'date-time',
    example: '2027-04-01T00:00:00Z',
    description:
      'Когда доступ истечёт, ISO 8601 с часовым поясом. null или поле отсутствует — без срока. Дата должна быть в будущем',
  })
  @IsOptional()
  @IsMeetingInstant()
  expiresAt?: string | null;
}
