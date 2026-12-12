import { ApiProperty } from '@nestjs/swagger';
import { RecordingAudioStatus } from '../../../generated/prisma/client.js';

export class RecordingAudioParticipantDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Иван Иванов' })
  name: string;
}

export class RecordingAudioTrackDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'TR_microphone' })
  trackId: string;

  @ApiProperty({ format: 'uuid', description: 'Подключение устройства' })
  sessionId: string;

  @ApiProperty({ type: RecordingAudioParticipantDto })
  participant: RecordingAudioParticipantDto;

  @ApiProperty({
    enum: RecordingAudioStatus,
    enumName: 'RecordingAudioStatus',
  })
  status: RecordingAudioStatus;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Начало файла по метаданным Egress, не время команды запуска',
  })
  startedAt: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  endedAt: Date | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Длительность файла в секундах',
  })
  duration: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Размер файла в байтах',
  })
  fileSize: string | null;
}

export class RecordingAudioTrackListDto {
  @ApiProperty({ type: [RecordingAudioTrackDto] })
  items: RecordingAudioTrackDto[];
}
