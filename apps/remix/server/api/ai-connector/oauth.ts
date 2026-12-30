import { getOptionalNonEmbedSession } from '@documenso/auth/server/lib/session/embed-session-restrictions';
import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import {
  createAiConnectionCode,
  deleteAiConnection,
  deleteAiConnectionByToken,
  exchangeAiConnectionCode,
  findAiConnections,
} from '@documenso/lib/server-only/ai-connector/ai-connections';
import { describeRedirect, redirectMatches } from '@documenso/lib/server-only/ai-connector/redirect-policy';
import {
  deriveClientSecret,
  openValue,
  safeEqual,
  sealValue,
} from '@documenso/lib/server-only/ai-connector/signed-value';
import { createRateLimitMiddleware } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { aiConnectorAuthRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';
import { getTeams } from '@documenso/lib/server-only/team/get-teams';
import { canExecuteTeamAction } from '@documenso/lib/utils/teams';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { html } from 'hono/html';
import { z } from 'zod';

import { csrfMiddleware } from '../../csrf-middleware';
import type { HonoEnv } from '../../router';
import { renderPage, renderProblem } from './html';

const SCOPE = 'documents';
const REQUEST_TTL_MS = 30 * 60_000;
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;

const issuer = () => NEXT_PUBLIC_WEBAPP_URL().replace(/\/$/, '');

export const aiConnectorResourceUrl = () => `${issuer()}/mcp`;

export const resourceMetadataUrl = () => `${issuer()}/.well-known/oauth-protected-resource/mcp`;

const ZClient = z.object({
  name: z.string(),
  redirectUris: z.array(z.string()).min(1),
  authMethod: z.enum(AUTH_METHODS),
});

const ZRegistration = z.object({
  redirect_uris: z.array(z.string().max(500)).min(1).max(20),
  client_name: z.string().optional(),
  token_endpoint_auth_method: z.enum(AUTH_METHODS).catch('none').default('none'),
});

const ZPendingRequest = z.object({
  clientId: z.string(),
  redirectUri: z.string(),
  codeChallenge: z.string(),
  state: z.string().optional(),
  expiresAt: z.number(),
});

type PendingRequest = z.infer<typeof ZPendingRequest>;

const openClient = (clientId: string) => ZClient.safeParse(openValue('client', clientId)).data ?? null;

const openPendingRequest = (sealed: string) => {
  const pending = ZPendingRequest.safeParse(openValue('request', sealed)).data;

  return pending && pending.expiresAt > Date.now() ? pending : null;
};

/** Control and direction-changing characters could disguise the name on the approval page. */
const cleanName = (name: string | undefined) =>
  (name ?? '')
    .replace(/[\p{C}\p{Z}]+/gu, ' ')
    .trim()
    .slice(0, 60);

const oauthError = (c: Context<HonoEnv>, error: string, description: string, status: 400 | 401 = 400) => {
  c.header('Cache-Control', 'no-store');

  return c.json({ error, error_description: description }, status);
};

/**
 * Send the person back to the app with a page instead of a redirect. The browser applies
 * our `form-action` policy to every hop after a form is posted, so a redirect to an app
 * would be cancelled without a word. The link also covers apps that need a click to open.
 */
const sendBackToApp = (c: Context<HonoEnv>, pending: PendingRequest, params: Record<string, string>) => {
  const url = new URL(pending.redirectUri);

  for (const [key, value] of Object.entries({ ...params, iss: issuer() })) {
    url.searchParams.set(key, value);
  }

  if (pending.state !== undefined) {
    url.searchParams.set('state', pending.state);
  }

  return renderPage(c, {
    title: 'Returning to your app',
    head: html`<meta http-equiv="refresh" content="0;url=${url.toString()}" />`,
    body: html`<h1>Returning you to your app</h1>
      <p>This page should move on by itself.</p>
      <div class="row"><a class="button primary" href="${url.toString()}">Continue</a></div>`,
  });
};

const authorizationServerMetadata = () => ({
  issuer: issuer(),
  authorization_endpoint: `${issuer()}/oauth/authorize`,
  token_endpoint: `${issuer()}/oauth/token`,
  registration_endpoint: `${issuer()}/oauth/register`,
  revocation_endpoint: `${issuer()}/oauth/revoke`,
  scopes_supported: [SCOPE],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code'],
  token_endpoint_auth_methods_supported: AUTH_METHODS,
  revocation_endpoint_auth_methods_supported: AUTH_METHODS,
  code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
});

const protectedResourceMetadata = () => ({
  resource: aiConnectorResourceUrl(),
  authorization_servers: [issuer()],
  scopes_supported: [SCOPE],
  bearer_methods_supported: ['header'],
  resource_name: 'Kipnetic Sign',
});

const parseBasicAuth = (header: string | undefined) => {
  if (!header?.toLowerCase().startsWith('basic ')) {
    return null;
  }

  const [id = '', secret = ''] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');

  try {
    return { id: decodeURIComponent(id), secret: decodeURIComponent(secret) };
  } catch {
    // Malformed encoding from the caller: treated as no credentials, so the request is refused.
    return null;
  }
};

/** Work out which app is calling, and check its secret when it was given one. */
const authenticateClient = (c: Context<HonoEnv>, form: URLSearchParams) => {
  const basic = parseBasicAuth(c.req.header('authorization'));

  const clientId = basic?.id ?? form.get('client_id') ?? '';
  const client = openClient(clientId);

  if (!client) {
    return null;
  }

  if (client.authMethod !== 'none') {
    const secret = basic?.secret ?? form.get('client_secret') ?? '';

    if (!safeEqual(secret, deriveClientSecret(clientId))) {
      return null;
    }
  }

  return { clientId, client };
};

const authRateLimit = createRateLimitMiddleware(aiConnectorAuthRateLimit);

export const aiConnectorAuthRoute = new Hono<HonoEnv>()
  .use('/oauth/*', authRateLimit)
  .use('/oauth/*', bodyLimit({ maxSize: 64 * 1024 }))
  .use('/ai-apps', authRateLimit)
  .get('/.well-known/oauth-authorization-server', (c) => c.json(authorizationServerMetadata()))
  .get('/.well-known/oauth-authorization-server/mcp', (c) => c.json(authorizationServerMetadata()))
  .get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata()))
  .get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(protectedResourceMetadata()))

  .post('/oauth/register', async (c) => {
    const parsed = ZRegistration.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) {
      return oauthError(c, 'invalid_client_metadata', 'redirect_uris is required.');
    }

    const requested = parsed.data;

    // Apps often list callbacks for all their versions. Keep the ones we know.
    const redirectUris = requested.redirect_uris.filter((uri) => describeRedirect(uri) !== null);

    if (redirectUris.length === 0) {
      c.get('logger').warn({
        event: 'ai-connector.redirect_refused',
        redirectUris: requested.redirect_uris,
        clientName: cleanName(requested.client_name),
      });

      return oauthError(c, 'invalid_redirect_uri', 'This app is not on the list of allowed apps.');
    }

    const authMethod = requested.token_endpoint_auth_method;

    const clientId = sealValue('client', {
      name: cleanName(requested.client_name),
      redirectUris,
      authMethod,
    } satisfies z.infer<typeof ZClient>);

    c.header('Cache-Control', 'no-store');

    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        ...(authMethod === 'none' ? {} : { client_secret: deriveClientSecret(clientId), client_secret_expires_at: 0 }),
        client_name: requested.client_name,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: SCOPE,
      },
      201,
    );
  })

  .get('/oauth/authorize', async (c) => {
    const query = c.req.query();

    let sealed = query.request;

    if (!sealed) {
      const client = openClient(query.client_id ?? '');
      const redirectUri = query.redirect_uri ?? '';

      const isKnownRedirect =
        client?.redirectUris.some((registered) => redirectMatches(registered, redirectUri)) &&
        describeRedirect(redirectUri) !== null;

      // Never send anyone to an address we have not checked, so these stop here.
      if (!client || !isKnownRedirect) {
        return renderProblem(c, 'The app is not registered here, or its return address is not one we allow.');
      }

      const isValid =
        query.response_type === 'code' &&
        query.code_challenge_method === 'S256' &&
        /^[A-Za-z0-9_-]{43}$/.test(query.code_challenge ?? '');

      if (!isValid) {
        return renderProblem(c, 'The app sent an incomplete sign in request.');
      }

      if (query.resource && query.resource.replace(/\/$/, '') !== aiConnectorResourceUrl()) {
        return renderProblem(c, 'The app asked for access to a different service.');
      }

      sealed = sealValue('request', {
        clientId: query.client_id,
        redirectUri,
        codeChallenge: query.code_challenge,
        state: query.state,
        expiresAt: Date.now() + REQUEST_TTL_MS,
      } satisfies PendingRequest);
    }

    const pending = openPendingRequest(sealed);
    const client = pending ? openClient(pending.clientId) : null;

    if (!pending || !client) {
      return renderProblem(c, 'This sign in request has expired.');
    }

    const { user } = await getOptionalNonEmbedSession(c);

    if (!user) {
      // One sealed value survives the trip through the sign in page, where a full query string would not.
      const returnTo = `/oauth/authorize?request=${sealed}`;

      return c.redirect(`${issuer()}/signin?returnTo=${encodeURIComponent(returnTo)}`);
    }

    const teams = (await getTeams({ userId: user.id })).filter((team) =>
      canExecuteTeamAction('MANAGE_TEAM', team.currentTeamRole),
    );

    if (teams.length === 0) {
      return renderProblem(c, 'Only someone who manages a team can connect an AI app to it.');
    }

    const destination = describeRedirect(pending.redirectUri) ?? '';

    return renderPage(c, {
      title: 'Connect an AI app',
      body: html`<h1>Let ${destination} use Kipnetic Sign?</h1>
        <p class="muted">
          Signed in as ${user.email}.${client.name ? html` The app calls itself "${client.name}".` : ''}
        </p>
        <p>It will be able to:</p>
        <ul>
          <li>See your contracts, templates and who has signed</li>
          <li>Prepare new drafts</li>
          <li>Send, remind, cancel or delete, after asking you</li>
        </ul>
        <p>It cannot sign for you or for anyone else. It stays connected until you disconnect it.</p>
        <p class="muted">Only continue if you just started this from the app yourself.</p>
        <form method="post" action="${issuer()}/oauth/authorize">
          <input type="hidden" name="request" value="${sealed}" />
          ${
            teams.length === 1
              ? html`<input type="hidden" name="team" value="${teams[0].id}" />`
              : html`<label for="team">Team</label>
                  <select id="team" name="team">
                    ${teams.map((team) => html`<option value="${team.id}">${team.name}</option>`)}
                  </select>`
          }
          <div class="row">
            <button name="decision" value="deny">Cancel</button>
            <button class="primary" name="decision" value="approve">Connect</button>
          </div>
        </form>`,
    });
  })

  .post('/oauth/authorize', csrfMiddleware, async (c) => {
    const { user } = await getOptionalNonEmbedSession(c);
    const form = new URLSearchParams(await c.req.text());

    const pending = openPendingRequest(form.get('request') ?? '');
    const client = pending ? openClient(pending.clientId) : null;

    if (!pending || !client || !user) {
      return renderProblem(c, 'This sign in request has expired.');
    }

    if (form.get('decision') !== 'approve') {
      return sendBackToApp(c, pending, { error: 'access_denied' });
    }

    const destination = describeRedirect(pending.redirectUri);
    const teamId = z.coerce.number().int().positive().safeParse(form.get('team'));

    if (!destination || !teamId.success) {
      return renderProblem(c, 'The approval was incomplete.');
    }

    const isThisComputer = new URL(pending.redirectUri).protocol === 'http:';

    const code = await createAiConnectionCode({
      userId: user.id,
      teamId: teamId.data,
      // Web apps are named by where they live. Only apps on this computer have to be taken at their word.
      name: isThisComputer ? client.name || destination : destination,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
    });

    if (!code) {
      return renderProblem(c, 'Only someone who manages that team can connect an AI app to it.');
    }

    return sendBackToApp(c, pending, { code });
  })

  .post('/oauth/token', async (c) => {
    const form = new URLSearchParams(await c.req.text());

    const authenticated = authenticateClient(c, form);

    if (!authenticated) {
      return oauthError(c, 'invalid_client', 'Unknown app. Remove the connection and add it again.', 401);
    }

    if (form.get('grant_type') !== 'authorization_code') {
      return oauthError(c, 'unsupported_grant_type', 'Only authorization_code is supported.');
    }

    const token = await exchangeAiConnectionCode({
      code: form.get('code') ?? '',
      clientId: authenticated.clientId,
      redirectUri: form.get('redirect_uri') ?? undefined,
      codeVerifier: form.get('code_verifier') ?? '',
    });

    if (!token) {
      return oauthError(c, 'invalid_grant', 'The code is wrong, used or expired.');
    }

    c.header('Cache-Control', 'no-store');

    // No `expires_in`: the connection lasts until it is disconnected.
    return c.json({ access_token: token, token_type: 'Bearer', scope: SCOPE });
  })

  .post('/oauth/revoke', async (c) => {
    const form = new URLSearchParams(await c.req.text());

    if (!authenticateClient(c, form)) {
      return oauthError(c, 'invalid_client', 'Unknown app.', 401);
    }

    await deleteAiConnectionByToken(form.get('token') ?? '');

    return c.body(null, 200);
  })

  .get('/ai-apps', async (c) => {
    const { user } = await getOptionalNonEmbedSession(c);

    if (!user) {
      return c.redirect(`${issuer()}/signin?returnTo=${encodeURIComponent('/ai-apps')}`);
    }

    const connections = await findAiConnections(user.id);
    const formatDate = (date: Date) => date.toLocaleDateString('en-CA', { dateStyle: 'medium' });

    return renderPage(c, {
      title: 'AI apps',
      body: html`<h1>AI apps</h1>
        <p>To connect one, add this address in the app:</p>
        <p class="muted">${aiConnectorResourceUrl()}</p>
        ${connections.length === 0 ? html`<p>No apps are connected.</p>` : ''}
        ${connections.map(
          (connection) =>
            html`<div class="item">
              <div>
                <p>${connection.name}</p>
                <p class="muted">
                  Added ${formatDate(connection.createdAt)},
                  ${connection.lastUsedAt ? `last used ${formatDate(connection.lastUsedAt)}` : 'not used yet'}
                </p>
              </div>
              <form method="post" action="${issuer()}/ai-apps">
                <input type="hidden" name="id" value="${connection.id}" />
                <button aria-label="Disconnect ${connection.name}">Disconnect</button>
              </form>
            </div>`,
        )}
        <div class="row"><a class="button" href="${issuer()}/">Back to documents</a></div>`,
    });
  })

  .post('/ai-apps', csrfMiddleware, bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const { user } = await getOptionalNonEmbedSession(c);

    if (!user) {
      return c.redirect(`${issuer()}/signin?returnTo=${encodeURIComponent('/ai-apps')}`, 303);
    }

    const form = new URLSearchParams(await c.req.text());

    await deleteAiConnection({ id: form.get('id') ?? '', userId: user.id });

    return c.redirect(`${issuer()}/ai-apps`, 303);
  });
