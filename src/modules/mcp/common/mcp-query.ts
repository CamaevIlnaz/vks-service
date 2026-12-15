import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto.js';

export function pagination(page: number, limit: number): PaginationQueryDto {
  const query = new PaginationQueryDto();

  query.page = page;
  query.limit = limit;

  return query;
}

export function textOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();

  return trimmed.length === 0 ? undefined : trimmed;
}

export function emptyToNull(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length === 0 ? null : trimmed;
}
