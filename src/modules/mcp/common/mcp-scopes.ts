export const MCP_SCOPES = [
  'meetings:read',
  'meetings:write',
  'rooms:read',
  'rooms:write',
  'documents:read',
  'documents:write',
  'recordings:read',
  'recordings:write',
  'transcriptions:read',
  'transcriptions:write',
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

export const MCP_SCOPE_LABELS: Record<McpScope, string> = {
  'meetings:read': 'Просмотр встреч',
  'meetings:write': 'Создание и изменение встреч',
  'rooms:read': 'Просмотр комнат и участников',
  'rooms:write': 'Создание и изменение комнат',
  'documents:read': 'Просмотр документов',
  'documents:write': 'Создание и изменение документов',
  'recordings:read': 'Просмотр записей и ссылок на файл',
  'recordings:write': 'Запись, изменение и доступ к записям',
  'transcriptions:read': 'Просмотр расшифровок',
  'transcriptions:write': 'Запуск и правка расшифровок',
};

export const MCP_BROWSER_COOKIE = 'mcp_browser';
export const ACCESS_TOKEN_PREFIX = 'vksat_';
export const REFRESH_TOKEN_PREFIX = 'vksrt_';

export const CONFIRMATION_MESSAGE =
  'Откройте confirmUrl в браузере под тем же аккаунтом и подтвердите действие. ' +
  'Затем вызовите инструмент снова с confirmationId. ' +
  'Идентификатор нельзя выдумать: без одобрения на странице действие не выполняется.';
