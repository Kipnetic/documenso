import { SOURCE_CODE_URL } from '@documenso/lib/constants/app';
import type { Context } from 'hono';
import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

import type { HonoEnv } from '../../router';

type PageBody = HtmlEscapedString | Promise<HtmlEscapedString>;

type RenderPageOptions = {
  title: string;
  body: PageBody;
  head?: PageBody;
  status?: 200 | 400 | 404;
};

/**
 * A small standalone page. Everything interpolated is escaped by `html`.
 */
export const renderPage = (c: Context<HonoEnv>, { title, body, head, status = 200 }: RenderPageOptions) => {
  c.header('Cache-Control', 'no-store');
  // Not `no-referrer`: browsers then send `Origin: null` with the form, which our origin check refuses.
  c.header('Referrer-Policy', 'same-origin');
  c.header('X-Frame-Options', 'DENY');
  c.header('X-Content-Type-Options', 'nosniff');

  return c.html(
    html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <meta name="robots" content="noindex" />
          <title>${title} - Kipnetic Sign</title>
          ${head ?? ''}
          <style nonce="${c.get('cspNonce')}">
            :root { color-scheme: dark; }
            * { box-sizing: border-box; }
            body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px;
              background: #262626; color: #f5f5f5; font: 16px/1.5 Inter, system-ui, sans-serif; }
            main { width: 100%; max-width: 460px; }
            .card { border: 1px solid #454545; border-radius: 12px; padding: 24px; background: #2d2d2d; }
            h1 { font-size: 22px; line-height: 1.3; margin: 0 0 12px; }
            p { margin: 0 0 14px; }
            ul { margin: 0 0 18px; padding-left: 20px; }
            li { margin-bottom: 6px; }
            .muted { color: #b8b8b8; font-size: 14px; overflow-wrap: anywhere; }
            .row { display: flex; gap: 12px; margin-top: 20px; }
            .item { display: flex; gap: 12px; align-items: center; justify-content: space-between;
              padding: 14px 0; border-top: 1px solid #454545; }
            .item p { margin: 0; }
            button, .button { flex: 1; min-height: 44px; padding: 10px 16px; border-radius: 8px; font: inherit;
              font-weight: 600; cursor: pointer; border: 1px solid #5c5c5c; background: transparent; color: inherit;
              text-align: center; text-decoration: none; }
            .item button { flex: none; }
            .primary { background: #d96c2c; border-color: #d96c2c; color: #171717; }
            button:focus-visible, a:focus-visible, select:focus-visible { outline: 3px solid #f0a878; outline-offset: 2px; }
            label { display: block; font-weight: 600; margin-bottom: 6px; }
            select { width: 100%; min-height: 44px; padding: 8px; font: inherit; border-radius: 8px;
              background: #262626; color: inherit; border: 1px solid #5c5c5c; }
            a { color: #f0a878; }
            footer { margin-top: 16px; text-align: center; }
          </style>
        </head>
        <body>
          <main>
            <div class="card">${body}</div>
            <footer class="muted"><a href="${SOURCE_CODE_URL}">Source code</a></footer>
          </main>
        </body>
      </html>`,
    status,
  );
};

export const renderProblem = (c: Context<HonoEnv>, message: string) =>
  renderPage(c, {
    title: 'Could not connect',
    status: 400,
    body: html`<h1>Could not connect this app</h1><p>${message}</p>
      <p class="muted">Nothing was connected. Start again from the app.</p>`,
  });
