import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { PASSWORD_RESET_TOKEN_PATTERN } from '../auth.constants.js';

export class ResetPasswordDto {
  @ApiProperty({
    description: 'Одноразовый токен из ссылки в письме',
    minLength: 43,
    maxLength: 43,
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Matches(PASSWORD_RESET_TOKEN_PATTERN)
  token: string;

  @ApiProperty({
    example: 'correct-horse-battery',
    minLength: 8,
    maxLength: 128,
  })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;
}
