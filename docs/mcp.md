# MCP-сервер VKS

Универсальный MCP-интерфейс к встречам, комнатам, документам, записям и расшифровкам. Он не привязан к конкретной модели: Claude, ChatGPT, Qwen, Cursor и любой другой клиент с Streamable HTTP и OAuth 2.1 работают одинаково.

Инструменты вызывают существующие сервисы NestJS. Отдельного backend и общего административного токена нет: каждый вызов идёт от имени пользователя, который сам выдал доступ клиенту.

## Адрес

Приложение слушает MCP на корне origin, без `API_PREFIX`:

```text
POST https://<хост>/mcp
```

`API_PREFIX` (обычно `api`) по-прежнему относится только к REST. Рядом с `/mcp` открыты:

- `GET /.well-known/oauth-protected-resource`
- `GET /.well-known/oauth-protected-resource/mcp`
- `GET /.well-known/oauth-authorization-server`
- `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/register`, `POST /oauth/revoke`
- `GET /oauth/confirm/<id>` — подтверждение разрушительного действия MCP
- `GET /recording-links/<token>` — короткий поток записи, не тело MCP

Интерфейс входа и согласия живёт на React: `/login` и `/oauth/consent`. Управление подключёнными AI-приложениями — в разделе «Аккаунт» через `/api/ai-assistants`.

Публичный origin берётся из `APP_URL`. Audience токена — `APP_URL` без пути + `/mcp`, например `https://vks.example.com/mcp`.

## Nginx

HTTPS завершается на Nginx. Nest получает обычный HTTP. Для Streamable HTTP нельзя буферизовать ответ и нужно проксировать корень, а не только `/api`. Страницы `/login` и `/oauth/consent` отдаёт React, а `/oauth/authorize`, `/oauth/token`, `/oauth/register`, `/oauth/revoke` и `/oauth/confirm` — Nest.

```nginx
location /mcp {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Authorization $http_authorization;
}

location /oauth/authorize {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
}

location /oauth/token {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
}

location /oauth/register {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
}

location /oauth/revoke {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
}

location /oauth/confirm/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
}

location /.well-known/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
}

location /recording-links/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_buffering off;
}

location /api/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Authorization $http_authorization;
}
```

## OAuth 2.1

Существующий вход по email и паролю остаётся для сайта. Для MCP это authorization server:

- Authorization Code + PKCE, только `S256`. Метод `plain` отклоняется.
- Публичные клиенты: `token_endpoint_auth_method=none`. Секрет клиента не выпускается и не хранится.
- Динамическая регистрация: `POST /oauth/register`.
- Access token живёт 15 минут. В базе хранится только SHA-256.
- Refresh token живёт 14 дней, вращается при каждом обмене. Повтор старого refresh отзывает цепочку.
- `resource` обязан совпадать с URL MCP. Токен с другой audience не принимается.
- Разрешения запрашиваются явно. Пустой набор не выдаётся.

Порядок входа:

1. MCP-клиент открывает `GET /oauth/authorize` с `client_id`, `redirect_uri`, `state`, PKCE и scopes.
2. Сервер проверяет параметры и сохраняет контекст. В браузер уходит только непрозрачный `requestId`.
3. Без браузерной сессии пользователь попадает на React `/login?requestId=...`.
4. После входа сайт вызывает `POST /api/ai-assistants/browser-session` с Bearer-токеном. Ответ `204`, в cookie `mcp_browser` кладётся отдельная серверная сессия, не сам Bearer.
5. React `/oauth/consent?requestId=...` читает `GET /api/ai-assistants/oauth-requests/:requestId`, затем вызывает `approve` или `deny`.
6. В ответе приходит `redirectTo` — стандартный OAuth redirect обратно в MCP-клиент с `code` или `error`. Секреты и access token в URL не передаются.

Cookie `mcp_browser`: `HttpOnly`, `SameSite=Lax`, ограниченный срок. `Secure` включается, когда `APP_URL` использует HTTPS. Подтверждение и установка cookie проверяют origin сайта и `CORS_ORIGINS`. Повторное подтверждение того же `requestId` отклоняется.

Разрешения:

```text
meetings:read / meetings:write
rooms:read / rooms:write
documents:read / documents:write
recordings:read / recordings:write
transcriptions:read / transcriptions:write
```

Клиенту обычно нужны и чтение, и изменение. Недостающий scope клиент получает как `insufficient_scope` и может запросить его отдельно.

Отзыв:

- `POST /oauth/revoke` с самим access или refresh token.
- `GET /api/ai-assistants/clients` — приложения, которым текущий пользователь выдал доступ.
- `DELETE /api/ai-assistants/clients/:clientId` — отзыв разрешений и токенов этого клиента только у текущего пользователя. Глобальная регистрация OAuth-клиента сохраняется. Уже выданные access token сразу перестают работать. Повторный отзыв безопасен.

Гость конференции MCP не получает. История чужих конференций через эти инструменты не открывается.

## Подтверждение удаления

Удаление и другие разрушительные действия не выполняются из-за фразы в описании инструмента и не принимают `confirm: true`. Сервер создаёт запрос и возвращает `confirmUrl`. Пользователь открывает ссылку, входит в свой аккаунт и нажимает «Подтвердить». Только после этого повторный вызов с `confirmationId` выполняет действие. Чужой, просроченный или не одобренный идентификатор отклоняется. Запрос живёт 10 минут и одноразовый.

Так подтверждаются удаление встречи, комнаты, документа, записи и расшифровки, исключение участника, отзыв доступа к записи, остановка записи и закрытие комнаты (`OPEN` → `CLOSED`).

## Записи и документы

`get_recording_link` возвращает ссылку на уже существующий поток просмотра или скачивания. Сам MP4 в ответ MCP не входит. Ссылка живёт 10 минут, а право проверяется снова при открытии.

Текст документа читается из Yjs-типа `content`. Если редактор открыт, берётся состояние в памяти Hocuspocus. Изменение текста идёт транзакцией Yjs через прямое подключение Hocuspocus и сохраняется тем же расширением Database, что и редактор. Поле `yjsState` обычным SQL не переписывается. Очень длинный текст в ответе обрезается, длина и признак обрезки остаются в метаданных.

Чтение и правка расшифровки не ставят запись в очередь GigaAM. Пока распознавание идёт, удалить расшифровку нельзя. У реплики меняется только текст: участник и метки времени сохраняются.

## MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

Транспорт — Streamable HTTP. URL — `http://127.0.0.1:3000/mcp` локально или `https://<хост>/mcp` на сервере. Inspector сам откроет OAuth: регистрация, вход через React `/login` и экран разрешений `/oauth/consent`. После подключения доступны `tools/list` и `tools/call`.

Проверка без Inspector — официальный клиент `@modelcontextprotocol/client` и сценарий `test/mcp.e2e-spec.ts`: инициализация, список инструментов, чтение, создание, изменение, удаление с подтверждением и ошибки доступа.

## Claude, ChatGPT, Cursor и другие клиенты

В настройках коннектора или custom MCP укажите URL `https://<хост>/mcp`. Клиент читает protected resource metadata, находит authorization server и проводит пользователя через PKCE. Отдельный ключ API вводить не нужно.

Если клиент просит список scope, передайте нужные пары `read` и `write`. Если поле пустое, клиент обычно берёт `scopes_supported` из метаданных.

Redirect URI клиента должен быть `https`, loopback `http://127.0.0.1` / `http://localhost`, либо собственная схема приложения вроде `cursor:`. Схемы `javascript:`, `data:` и `file:` не принимаются.

После отзыва через `/api/ai-assistants/clients/:clientId` клиент получит `401` и должен пройти вход заново.
