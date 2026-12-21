import { ForbiddenException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

/** Отклоняет браузерный запрос с чужого origin. Запрос без Origin и Referer не считается cross-origin. */
export function assertAllowedOrigin(
  request: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
): void {
  const origin = headerValue(request.headers.origin);

  if (origin) {
    if (!allowedOrigins.has(origin)) {
      throw new ForbiddenException('Запрос с недопустимого origin');
    }

    return;
  }

  const referer = headerValue(request.headers.referer);

  if (!referer) {
    return;
  }

  try {
    if (!allowedOrigins.has(new URL(referer).origin)) {
      throw new ForbiddenException('Запрос с недопустимого origin');
    }
  } catch (error) {
    if (error instanceof ForbiddenException) {
      throw error;
    }

    throw new ForbiddenException('Запрос с недопустимого origin');
  }
}

export function allowedSiteOrigins(
  appOrigin: string,
  extraOrigins: string[],
): Set<string> {
  return new Set([appOrigin, ...extraOrigins]);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }

  return undefined;
}
