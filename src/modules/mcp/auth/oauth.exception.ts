import { HttpException } from '@nestjs/common';

export class OauthException extends HttpException {
  constructor(
    error: string,
    description: string,
    status = 400,
    readonly redirectTo?: string,
  ) {
    super({ error, error_description: description }, status);
  }
}
