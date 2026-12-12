import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { RecordingTranscriptionStatus } from '../../../generated/prisma/client.js';

export class TranscriptWordDto {
  @ApiProperty({ example: 'Давайте' })
  text: string;

  @ApiProperty({
    example: 1200,
    description: 'Миллисекунды от начала аудиофайла дорожки',
  })
  startTime: number;

  @ApiProperty({ example: 1800 })
  endTime: number;
}

export class TranscriptSegmentDto {
  @ApiProperty({ format: 'uuid' })
  participantId: string;

  @ApiProperty({ example: 'Ильназ' })
  participantName: string;

  @ApiProperty({ format: 'uuid' })
  audioTrackId: string;

  @ApiProperty({
    example: 1200,
    description:
      'Миллисекунды от начала аудиофайла этой дорожки, не от начала общего MP4',
  })
  startTime: number;

  @ApiProperty({ example: 4500 })
  endTime: number;

  @ApiProperty({ example: 'Давайте обсудим архитектуру' })
  text: string;

  @ApiPropertyOptional({
    type: [TranscriptWordDto],
    nullable: true,
    description: 'Метки слов. null, если модель их не вернула',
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

  @ApiProperty({ type: [TranscriptSegmentDto] })
  segments: TranscriptSegmentDto[];
}
