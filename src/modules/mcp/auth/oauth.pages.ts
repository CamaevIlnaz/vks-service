export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #121212;
      --text: #f4f4f4;
      --label: #dedede;
      --muted: #8f8f8f;
      --field: #1c1c1c;
      --line: #2c2c2c;
      --button: #e7e7e7;
      --button-text: #1a1a1a;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 32px 16px;
      background: var(--bg);
      color: var(--text);
      font: 16px/1.4 "Segoe UI", system-ui, sans-serif;
    }
    main {
      width: min(100%, 360px);
    }
    h1 {
      margin: 0 0 28px;
      font-size: 32px;
      font-weight: 700;
      letter-spacing: -0.03em;
      text-align: center;
    }
    p {
      margin: 0 0 22px;
      color: var(--label);
      text-align: center;
    }
    .error {
      margin: -8px 0 18px;
      color: #ffb4b4;
      text-align: center;
    }
    label {
      display: block;
      margin: 0 0 8px;
      color: var(--label);
      font-size: 14px;
    }
    input[type="email"],
    input[type="password"],
    input[type="text"] {
      width: 100%;
      height: 48px;
      margin: 0 0 18px;
      padding: 0 14px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: var(--field);
      color: var(--text);
      font: inherit;
    }
    input::placeholder { color: #6e6e6e; }
    input:focus {
      outline: none;
      border-color: #4a4a4a;
    }
    input:-webkit-autofill {
      -webkit-text-fill-color: var(--text);
      caret-color: var(--text);
      box-shadow: 0 0 0 1000px var(--field) inset;
    }
    .password { position: relative; }
    .password input { padding-right: 46px; }
    .eye {
      position: absolute;
      top: 6px;
      right: 6px;
      width: 36px;
      height: 36px;
      padding: 0;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: #9a9a9a;
      cursor: pointer;
    }
    .eye:hover { color: var(--text); }
    .eye svg { display: block; margin: 0 auto; }
    .eye .shut { display: none; }
    .eye.is-shown .open { display: none; }
    .eye.is-shown .shut { display: block; }
    button.primary,
    button.secondary {
      display: block;
      width: 100%;
      height: 48px;
      margin: 8px 0 0;
      border-radius: 12px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    button.primary {
      border: 0;
      background: var(--button);
      color: var(--button-text);
    }
    button.primary:hover { background: #f4f4f4; }
    button.secondary {
      border: 0;
      background: transparent;
      color: var(--muted);
    }
    button.secondary:hover { color: var(--text); }
    .scopes {
      margin: 0 0 8px;
      padding: 0;
      list-style: none;
    }
    .scopes li {
      margin: 0 0 10px;
      color: var(--label);
      font-size: 15px;
      text-align: left;
    }
    .scopes .code {
      color: var(--muted);
      font-size: 13px;
    }
    .clients {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .clients li {
      margin: 0 0 18px;
      text-align: left;
    }
    .muted { color: var(--muted); font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    ${body}
  </main>
  <script>
    document.querySelectorAll('[data-reveal]').forEach((button) => {
      const input = document.getElementById(button.getAttribute('data-reveal'));
      if (!input) return;
      button.addEventListener('click', () => {
        const shown = input.type === 'text';
        input.type = shown ? 'password' : 'text';
        button.classList.toggle('is-shown', !shown);
        button.setAttribute('aria-label', shown ? 'Показать пароль' : 'Скрыть пароль');
      });
    });
  </script>
</body>
</html>`;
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
      <button class="primary" type="submit" name="decision" value="approve">Подтвердить</button>
      <button class="secondary" type="submit" name="decision" value="reject">Отклонить</button>
    </form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return page(title, `<p>${escapeHtml(message)}</p>`);
}
