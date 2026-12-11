import { ApiProperty } from '@nestjs/swagger';
import { RecordingUserDto } from './recording.dto.js';

export interface RecordingShareView {
  id: string;
  sharedById: number;
  createdAt: Date;
  expiresAt: Date | null;
  user: RecordingUserDto;
}

export class RecordingShareDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ type: RecordingUserDto })
  user: RecordingUserDto;

  @ApiProperty({ example: 1, description: 'Кто выдал доступ' })
  sharedById: number;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'null — доступ без срока',
  })
  expiresAt: Date | null;

  static fromEntity(share: RecordingShareView): RecordingShareDto {
    return {
      id: share.id,
      user: {
        id: share.user.id,
        name: share.user.name,
        email: share.user.email,
        avatarUrl: share.user.avatarUrl,
      },
      sharedById: share.sharedById,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
    };
  }
}

export class RecordingShareListDto {
  @ApiProperty({ type: [RecordingShareDto] })
  items: RecordingShareDto[];
}
