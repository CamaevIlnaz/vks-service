import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { RecordingTranscriptionStatus } from '../../../generated/prisma/client.js';

export class TranscriptWordDto {
  @ApiProperty({ example: 'Давайте' })
  text: string;

  @ApiProperty({
    example: 12000,
    description: 'Миллисекунды от начала MP4',
  })
  startTime: number;

  @ApiProperty({ example: 12800 })
  endTime: number;
}

export class TranscriptSegmentDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  participantId: string;

  @ApiProperty({ example: 'Ильназ' })
  participantName: string;

  @ApiProperty({
    example: 12000,
    description: 'Миллисекунды от начала общего MP4',
  })
  startTime: number;

  @ApiProperty({ example: 15500 })
  endTime: number;

  @ApiProperty({ example: 'Давайте обсудим архитектуру' })
  text: string;

  @ApiPropertyOptional({
    type: [TranscriptWordDto],
    nullable: true,
    description:
      'Метки слов на шкале MP4. null, если модель их не вернула или их нельзя поставить на эту шкалу',
  })
  words: TranscriptWordDto[] | null;
}

export class RecordingTranscriptionStatusDto {
  @ApiProperty({
    enum: RecordingTranscriptionStatus,
    enumName: 'RecordingTranscriptionStatus',
  })
  status: RecordingTranscriptionStatus;

  @ApiProperty({ type: String, nullable: true })
  errorMessage: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt: Date | null;
}

export class RecordingTranscriptDto {
  @ApiProperty({
    enum: RecordingTranscriptionStatus,
    enumName: 'RecordingTranscriptionStatus',
  })
  status: RecordingTranscriptionStatus;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 1800000,
    description: 'Длительность MP4 в миллисекундах. Пусто, пока файл не измерен',
  })
  duration: number | null;

  @ApiProperty({
    type: [TranscriptSegmentDto],
    description:
      'Реплики всех участников по времени MP4. Одновременная речь остаётся пересекающимися интервалами',
  })
  segments: TranscriptSegmentDto[];
}
