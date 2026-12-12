import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';
import { PASSWORD_RESET_TTL_SECONDS } from '../auth/auth.constants.js';

@Injectable()
export class MailService {
  private readonly transporter?: Transporter;
  private readonly from?: string;

  constructor(configService: ConfigService) {
    if (configService.get<boolean>('mail.enabled') === false) {
      return;
    }

    const port = configService.getOrThrow<number>('mail.port');

    this.from = configService.getOrThrow<string>('mail.from');
    this.transporter = createTransport({
      host: configService.getOrThrow<string>('mail.host'),
      port,
      secure: port === 465,
      requireTLS: port === 587,
      auth: {
        user: configService.getOrThrow<string>('mail.user'),
        pass: configService.getOrThrow<string>('mail.password'),
      },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
  }

  sendPasswordReset(to: string, resetUrl: string): Promise<unknown> {
    if (!this.transporter || !this.from) {
      return Promise.reject(
        new ServiceUnavailableException('Отправка почты временно отключена'),
      );
    }

    const minutes = PASSWORD_RESET_TTL_SECONDS / 60;

    return this.transporter.sendMail({
      from: this.from,
      to,
      subject: 'Сброс пароля',
      text: [
        'Чтобы задать новый пароль, перейдите по ссылке:',
        resetUrl,
        '',
        `Ссылка действует ${minutes} минут. Если вы не запрашивали сброс, проигнорируйте это письмо.`,
      ].join('\n'),
    });
  }
}
