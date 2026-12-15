import { MCP_SCOPE_LABELS, type McpScope } from '../common/mcp-scopes.js';

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function scopeLabel(scope: string): string {
  return scope in MCP_SCOPE_LABELS
    ? MCP_SCOPE_LABELS[scope as McpScope]
    : scope;
}

export function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: sans-serif; margin: 2rem auto; max-width: 36rem; line-height: 1.45; color: #1c1917; }
    h1 { font-size: 1.4rem; }
    label { display: block; margin: 0.8rem 0 0.2rem; }
    input { width: 100%; box-sizing: border-box; padding: 0.5rem; }
    button { margin: 1rem 0.5rem 0 0; padding: 0.5rem 0.9rem; }
    .muted { color: #57534e; }
    ul { padding-left: 1.2rem; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${body}
</body>
</html>`;
}

export function loginPage(returnTo: string, error?: string): string {
  return page(
    'Вход в VKS',
    `${error ? `<p>${escapeHtml(error)}</p>` : '<p>Войдите в свою учётную запись, чтобы подключить AI-клиент.</p>'}
    <form method="post" action="/oauth/login">
      <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required maxlength="254">
      <label for="password">Пароль</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="128">
      <button type="submit">Войти</button>
    </form>`,
  );
}

export function consentPage(input: {
  action: string;
  clientName: string;
  scopes: string[];
}): string {
  const items = input.scopes
    .map(
      (scope) =>
        `<li>${escapeHtml(scopeLabel(scope))} <span class="muted">(${escapeHtml(scope)})</span></li>`,
    )
    .join('');

  return page(
    'Доступ для AI-клиента',
    `<p>Клиент <strong>${escapeHtml(input.clientName)}</strong> запрашивает доступ к вашему аккаунту VKS.</p>
    <ul>${items}</ul>
    <form method="post" action="${escapeHtml(input.action)}">
      <button type="submit" name="decision" value="allow">Разрешить</button>
      <button type="submit" name="decision" value="deny">Отклонить</button>
    </form>`,
  );
}

export function confirmPage(input: {
  summary: string;
  expiresAt: string;
  action: string;
}): string {
  return page(
    'Подтверждение действия',
    `<p>${escapeHtml(input.summary)}</p>
    <p class="muted">Запрос действует до ${escapeHtml(input.expiresAt)}. AI-клиент сам это действие не подтверждает.</p>
    <form method="post" action="${escapeHtml(input.action)}">
      <button type="submit" name="decision" value="approve">Подтвердить</button>
      <button type="submit" name="decision" value="reject">Отклонить</button>
    </form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return page(title, `<p>${escapeHtml(message)}</p>`);
}

export function clientsPage(
  clients: { id: string; name: string; scopes: string; createdAt: string }[],
): string {
  const rows =
    clients.length === 0
      ? '<p>Подключённых AI-клиентов нет.</p>'
      : clients
          .map(
            (client) => `<li>
              <strong>${escapeHtml(client.name)}</strong>
              <div class="muted">${escapeHtml(client.scopes)}</div>
              <div class="muted">с ${escapeHtml(client.createdAt)}</div>
              <form method="post" action="/oauth/clients/${escapeHtml(client.id)}/revoke">
                <button type="submit">Отозвать доступ</button>
              </form>
            </li>`,
          )
          .join('');

  return page(
    'AI-клиенты',
    `<p>Здесь можно отозвать доступ приложения, которому вы разрешили MCP.</p><ul>${rows}</ul>`,
  );
}
