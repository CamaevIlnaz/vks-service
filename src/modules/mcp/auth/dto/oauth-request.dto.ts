import { ApiProperty } from '@nestjs/swagger';

export class OauthRequestDto {
  @ApiProperty({ format: 'uuid' })
  requestId: string;

  @ApiProperty({ format: 'uuid' })
  clientId: string;

  @ApiProperty({ example: 'Claude' })
  clientName: string;

  @ApiProperty({
    type: [String],
    example: ['rooms:read', 'meetings:write'],
  })
  scopes: string[];

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt: string;
}

export class OauthDecisionDto {
  @ApiProperty({
    example:
      'http://127.0.0.1/callback?code=authorization-code&state=client-state',
    description:
      'Адрес MCP-клиента. Frontend открывает его как обычный OAuth redirect.',
  })
  redirectTo: string;
}
