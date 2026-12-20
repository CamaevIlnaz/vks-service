import { forwardRef, Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from '../../../../prisma/prisma.module.js';
import { UsersModule } from '../../../users/users.module.js';
import { AuthModule } from '../../auth.module.js';
import { YandexAuthController } from './yandex.controller.js';
import { YandexOauthClient } from './yandex.client.js';
import { YandexAuthService } from './yandex.service.js';

@Module({
  imports: [
    PrismaModule,
    UsersModule,
    ThrottlerModule,
    forwardRef(() => AuthModule),
  ],
  controllers: [YandexAuthController],
  providers: [YandexAuthService, YandexOauthClient],
})
export class YandexAuthModule {}
