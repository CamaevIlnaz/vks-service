import fastifyCookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { RequestMethod, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { SocketIoAdapter } from './common/socket-io.adapter.js';
import { LIVEKIT_WEBHOOK_CONTENT_TYPE } from './modules/media/media.constants.js';
import { AVATAR_MAX_BYTES } from './modules/users/avatar-file.js';
import { registerWebsocketDocs } from './websocket-docs.js';

export async function setupApp(app: NestFastifyApplication): Promise<void> {
  const uploadsDir = path.join(process.cwd(), 'uploads');
  await mkdir(uploadsDir, { recursive: true });

  await app.register(fastifyCookie);
  await app.register(multipart, {
    limits: { files: 1, fileSize: AVATAR_MAX_BYTES },
  });
  await app.register(fastifyStatic, {
    root: uploadsDir,
    prefix: '/uploads/',
    decorateReply: false,
  });

  const publicDir = path.join(process.cwd(), 'public');
  await mkdir(publicDir, { recursive: true });
  await app.register(fastifyStatic, {
    root: publicDir,
    prefix: '/public/',
    decorateReply: false,
    cacheControl: false,
    setHeaders(reply) {
      reply.header('Cache-Control', 'no-store');
    },
  });

  app
    .getHttpAdapter()
    .getInstance()
    .get('/', (_request, reply) => {
      void reply.redirect('/public/');
    });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // LiveKit подписывает сырые байты тела. Повторно собранный JSON подпись не пройдёт.
  app.useBodyParser(
    LIVEKIT_WEBHOOK_CONTENT_TYPE,
    { bodyLimit: 1_048_576 },
    (_request, body, done) => {
      try {
        done(null, JSON.parse(body.toString('utf8')));
      } catch {
        const error = new Error('Некорректное тело webhook') as Error & {
          statusCode: number;
        };
        error.statusCode = 400;
        done(error, undefined);
      }
    },
  );
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('preHandler', (request, _reply, done) => {
      const rawBody = (request.raw as { rawBody?: Buffer }).rawBody;

      if (rawBody) {
        (request as { rawBody?: Buffer }).rawBody = rawBody;
      }

      done();
    });

  const configService = app.get(ConfigService);

  registerWebsocketDocs(
    app,
    configService.getOrThrow<string>('app.swaggerPath'),
  );
  // `/mcp`, OAuth и well-known остаются на корне origin: клиенты MCP не ходят в API_PREFIX.
  // Nginx должен проксировать эти пути на Nest вместе с `/api`.
  app.setGlobalPrefix(configService.getOrThrow<string>('app.apiPrefix'), {
    exclude: [
      { path: 'mcp', method: RequestMethod.ALL },
      { path: 'mcp/{*path}', method: RequestMethod.ALL },
      { path: 'oauth/{*path}', method: RequestMethod.ALL },
      { path: '.well-known/{*path}', method: RequestMethod.ALL },
      { path: 'recording-links/{*path}', method: RequestMethod.ALL },
    ],
  });
  registerMcpCors(app, configService.getOrThrow<string[]>('app.corsOrigins'));
  app.useWebSocketAdapter(
    new SocketIoAdapter(
      app,
      configService.getOrThrow<string[]>('app.corsOrigins'),
    ),
  );
}

function registerMcpCors(
  app: NestFastifyApplication,
  extraOrigins: string[],
): void {
  const allowed = new Set(extraOrigins);

  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (request, reply, done) => {
      const path = request.url.split('?')[0] ?? '';
      const corsPath =
        path === '/mcp' ||
        path.startsWith('/oauth/') ||
        path.startsWith('/.well-known/') ||
        path.startsWith('/recording-links/');

      if (corsPath) {
        const origin = request.headers.origin;

        if (typeof origin === 'string' && isAllowedMcpOrigin(origin, allowed)) {
          reply.header('Access-Control-Allow-Origin', origin);
          reply.header('Vary', 'Origin');
          reply.header(
            'Access-Control-Allow-Headers',
            'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
          );
          reply.header(
            'Access-Control-Allow-Methods',
            'GET, POST, DELETE, OPTIONS',
          );
          reply.header('Access-Control-Expose-Headers', 'WWW-Authenticate');
          reply.header('Access-Control-Max-Age', '600');
        }

        if (request.method === 'OPTIONS') {
          void reply.status(204).send();
          return;
        }
      }

      done();
    });
}

function isAllowedMcpOrigin(origin: string, extra: Set<string>): boolean {
  let url: URL;

  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const host = url.hostname;

  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return true;
  }

  return extra.has(url.origin);
}
