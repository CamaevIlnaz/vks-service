import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { setupApp } from './app.setup.js';
import {
  CSRF_HEADER,
  REFRESH_TOKEN_COOKIE,
} from './modules/auth/auth.constants.js';
import { GUEST_TOKEN_HEADER } from './modules/conferences/guest-tokens.service.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    { rawBody: true },
  );

  await setupApp(app);
  app.enableShutdownHooks();

  const configService = app.get(ConfigService);
  const port = configService.getOrThrow<number>('app.port');
  const swaggerPath = configService.getOrThrow<string>('app.swaggerPath');

  const swaggerConfig = new DocumentBuilder()
    .setTitle('VKS Service')
    .setDescription(
      'События конференции — Socket.IO, namespace `/conferences`: [WebSocket](/websocket-docs/). Совместное редактирование документов — [Hocuspocus](/hocuspocus-docs/). MCP для внешних AI-клиентов: POST /mcp, подключение описано в docs/mcp.md.',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addCookieAuth(REFRESH_TOKEN_COOKIE)
    .addApiKey({ type: 'apiKey', in: 'header', name: CSRF_HEADER }, 'csrf')
    .addApiKey(
      { type: 'apiKey', in: 'header', name: GUEST_TOKEN_HEADER },
      'guest',
    )
    .build();

  SwaggerModule.setup(
    swaggerPath,
    app,
    () => SwaggerModule.createDocument(app, swaggerConfig),
    { useGlobalPrefix: false },
  );

  await app.listen(port, '0.0.0.0');
}

await bootstrap();
