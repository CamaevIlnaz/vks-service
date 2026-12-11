import { ApiProperty } from '@nestjs/swagger';
import {
  RecordingSource,
  RecordingStatus,
} from '../../../generated/prisma/client.js';

export class RecordingRoomDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Планёрка команды' })
  name: string;
}

export class RecordingUserDto {
  @ApiProperty({ example: 1 })
  id: number;

  @ApiProperty({ example: 'Иван Иванов' })
  name: string;

  @ApiProperty({ example: 'ivan@example.com' })
  email: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/uploads/avatars/1.png',
  })
  avatarUrl: string | null;
}

export interface RecordingView {
  id: string;
  roomId: string;
  createdById: number;
  title: string;
  status: RecordingStatus;
  source: RecordingSource;
  livekitRoomName: string | null;
  startedAt: Date | null;
  storageKey: string | null;
  mimeType: string;
  fileSize: number | null;
  duration: number | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  deletedAt: Date | null;
  room: {
    id: string;
    name: string;
    ownerId: number;
    deletedAt: Date | null;
  };
  createdBy: RecordingUserDto;
  shares: { id: string }[];
}

/** Запись комнаты и права текущего пользователя. Ключ файла клиенту не отдаётся. */
export class RecordingDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Планёрка 6 марта' })
  title: string;

  @ApiProperty({ enum: RecordingStatus, enumName: 'RecordingStatus' })
  status: RecordingStatus;

  @ApiProperty({
    enum: RecordingSource,
    enumName: 'RecordingSource',
    description:
      'CLIENT — файл загрузил браузер, LIVEKIT_EGRESS — серверная запись',
  })
  source: RecordingSource;

  @ApiProperty({ example: 'video/webm' })
  mimeType: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 1048576,
    description: 'Размер файла в байтах. Пусто, пока запись не готова',
  })
  fileSize: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 125,
    description: 'Длительность в секундах. Пусто, пока запись не готова',
  })
  duration: number | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt: Date | null;

  @ApiProperty({ type: RecordingRoomDto })
  room: RecordingRoomDto;

  @ApiProperty({ type: RecordingUserDto })
  createdBy: RecordingUserDto;

  @ApiProperty({
    description: 'Можно изменить название или удалить запись',
  })
  canEdit: boolean;

  @ApiProperty({
    description: 'Файл готов и его можно воспроизвести или скачать',
  })
  canDownload: boolean;

  @ApiProperty({ description: 'Можно выдавать и отзывать доступ' })
  canShare: boolean;

  static fromEntity(recording: RecordingView, viewerId: number): RecordingDto {
    const active =
      recording.deletedAt === null && recording.room.deletedAt === null;
    const canManage =
      active &&
      (recording.createdById === viewerId ||
        recording.room.ownerId === viewerId);

    return {
      id: recording.id,
      title: recording.title,
      status: recording.status,
      source: recording.source,
      mimeType: recording.mimeType,
      fileSize: recording.fileSize,
      duration: recording.duration,
      createdAt: recording.createdAt,
      updatedAt: recording.updatedAt,
      completedAt: recording.completedAt,
      room: { id: recording.room.id, name: recording.room.name },
      createdBy: {
        id: recording.createdBy.id,
        name: recording.createdBy.name,
        email: recording.createdBy.email,
        avatarUrl: recording.createdBy.avatarUrl,
      },
      canEdit: canManage,
      canDownload:
        active &&
        (canManage || recording.shares.length > 0) &&
        recording.status === RecordingStatus.READY &&
        recording.storageKey !== null,
      canShare: canManage,
    };
  }
}

export class RecordingListDto {
  @ApiProperty({ type: [RecordingDto] })
  items: RecordingDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Курсор следующей страницы. null, если это последняя страница',
  })
  nextCursor: string | null;
}
