import {
  Injectable,
  OnModuleInit,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { RECORDING_MIME_TYPES } from './recording.constants.js';

const hooked = new WeakSet<object>();

/**
 * Тело `video/webm` и `video/mp4` остаётся потоком.
 * Парсер Fastify с `parseAs: 'buffer'` прочитал бы файл в память целиком.
 */
export function registerRecordingBodyParser(
  fastify: FastifyInstance,
  maxBytes: number,
): void {
  for (const type of RECORDING_MIME_TYPES) {
    if (fastify.hasContentTypeParser(type)) {
      continue;
    }

    fastify.addContentTypeParser(
      type,
      { bodyLimit: maxBytes },
      (_request, payload, done) => {
        done(null, payload);
      },
    );
  }

  if (hooked.has(fastify)) {
    return;
  }

  hooked.add(fastify);
  fastify.addHook('onResponse', (request, _reply, done) => {
    const body = request.body;

    if (body instanceof Readable && !body.readableEnded && !body.destroyed) {
      body.destroy();
    }

    done();
  });
}

export function requestStream(request: FastifyRequest): Readable {
  if (request.body instanceof Readable) {
    return request.body;
  }

  throw new UnsupportedMediaTypeException(
    'Допустимы только video/webm и video/mp4',
  );
}

@Injectable()
export class RecordingBodyParser implements OnModuleInit {
  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit(): void {
    registerRecordingBodyParser(
      this.httpAdapterHost.httpAdapter.getInstance() as FastifyInstance,
      this.configService.getOrThrow<number>('recordings.maxBytes'),
    );
  }
}
