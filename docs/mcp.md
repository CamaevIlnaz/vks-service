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
- `GET/POST /oauth/authorize`, `POST /oauth/token`, `POST /oauth/register`, `POST /oauth/revoke`
- `GET /oauth/clients` — отзыв доступа AI-клиента в браузере
- `GET /recording-links/<token>` — короткий поток записи, не тело MCP

Публичный origin берётся из `APP_URL`. Audience токена — `APP_URL` без пути + `/mcp`, например `https://vks.example.com/mcp`.

## Nginx

HTTPS завершается на Nginx. Nest получает обычный HTTP. Для Streamable HTTP нельзя буферизовать ответ и нужно проксировать корень, а не только `/api`.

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

location /oauth/ {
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
- Страница `/oauth/clients`: пользователь входит тем же email и паролем и отзывает конкретного клиента. Уже выданные токены этого пользователя перестают работать.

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

Транспорт — Streamable HTTP. URL — `http://127.0.0.1:3000/mcp` локально или `https://<хост>/mcp` на сервере. Inspector сам откроет OAuth: регистрация, вход email/паролем VKS и экран разрешений. После подключения доступны `tools/list` и `tools/call`.

Проверка без Inspector — официальный клиент `@modelcontextprotocol/client` и сценарий `test/mcp.e2e-spec.ts`: инициализация, список инструментов, чтение, создание, изменение, удаление с подтверждением и ошибки доступа.

## Claude, ChatGPT, Cursor и другие клиенты

В настройках коннектора или custom MCP укажите URL `https://<хост>/mcp`. Клиент читает protected resource metadata, находит authorization server и проводит пользователя через PKCE. Отдельный ключ API вводить не нужно.

Если клиент просит список scope, передайте нужные пары `read` и `write`. Если поле пустое, клиент обычно берёт `scopes_supported` из метаданных.

Redirect URI клиента должен быть `https`, loopback `http://127.0.0.1` / `http://localhost`, либо собственная схема приложения вроде `cursor:`. Схемы `javascript:`, `data:` и `file:` не принимаются.

После отзыва на `/oauth/clients` клиент получит `401` и должен пройти вход заново.
