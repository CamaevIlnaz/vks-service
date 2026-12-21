import { ApiProperty } from '@nestjs/swagger';

export class AiAssistantClientDto {
  @ApiProperty({
    format: 'uuid',
    example: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
  })
  id: string;

  @ApiProperty({ example: 'Claude' })
  name: string;

  @ApiProperty({
    type: [String],
    example: ['rooms:read', 'meetings:write'],
  })
  scopes: string[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    example: '2026-12-21T10:00:00Z',
  })
  createdAt: string;
}
