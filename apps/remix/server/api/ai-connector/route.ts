import { APP_DOCUMENT_UPLOAD_SIZE_LIMIT } from '@documenso/lib/constants/app';
import { AppError } from '@documenso/lib/errors/app-error';
import { getAiConnectionByToken, isAiConnectionActive } from '@documenso/lib/server-only/ai-connector/ai-connections';
import { createRateLimitMiddleware } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { aiConnectorRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import { prisma } from '@documenso/prisma';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import contentDisposition from 'content-disposition';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { HonoEnv } from '../../router';
import type { ConnectorContext } from './documents';
import { resourceMetadataUrl } from './oauth';
import { createAiConnectorServer, createDraft, downloads, pendingUploads } from './tools';

const MEGABYTE = 1024 * 1024;
const UPLOAD_LINK_GONE = 'This upload link has been used or has expired.';

const resolveConnection = async (c: Context<HonoEnv>): Promise<ConnectorContext | null> => {
  const [, token] = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i) ?? [];
  const connection = token ? await getAiConnectionByToken(token) : null;

  if (!connection) {
    return null;
  }

  return {
    connection,
    metadata: {
      requestMetadata: c.get('context').requestMetadata,
      source: 'apiV2',
      auth: 'api',
      // The history shows the app as well as the person, so it is clear who did what.
      auditUser: {
        id: connection.user.id,
        email: connection.user.email,
        name: `${connection.user.name || connection.user.email} via ${connection.name}`,
      },
    },
  };
};

/**
 * What AI apps talk to. Every request stands alone, so a restart never breaks a connection.
 */
export const aiConnectorRoute = new Hono<HonoEnv>()
  .use('*', createRateLimitMiddleware(aiConnectorRateLimit))

  // Runs before the body is read, so strangers cannot make us hold large files in memory.
  .use('/uploads/:ticket', async (c, next) => {
    const waiting = pendingUploads.peek(c.req.param('ticket'));

    if (!waiting || !(await isAiConnectionActive(waiting.connectionId))) {
      return c.json({ error: UPLOAD_LINK_GONE }, 404);
    }

    await next();
  })

  .put('/uploads/:ticket', bodyLimit({ maxSize: APP_DOCUMENT_UPLOAD_SIZE_LIMIT * MEGABYTE }), async (c) => {
    const ticket = c.req.param('ticket');
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const upload = pendingUploads.take(ticket, pendingUploads.peek(ticket)?.connectionId ?? '');

    if (!upload) {
      return c.json({ error: UPLOAD_LINK_GONE }, 404);
    }

    try {
      return c.json(await createDraft(upload.context, upload.payload, bytes), 201);
    } catch (err) {
      c.get('logger').error({ event: 'ai-connector.upload_failed', err });

      const message = err instanceof AppError ? err.message : 'The draft could not be created from that file.';

      return c.json({ error: `${message} Call create_draft again for a new link.` }, 400);
    }
  })

  .get('/files/:ticket', async (c) => {
    const ticket = downloads.peek(c.req.param('ticket'));
    const file = ticket && (await isAiConnectionActive(ticket.connectionId)) ? ticket.value : null;

    const documentData = file ? await prisma.documentData.findUnique({ where: { id: file.documentDataId } }) : null;

    if (!file || !documentData) {
      return c.json({ error: 'This download link has expired.' }, 404);
    }

    const bytes = await getFileServerSide({
      type: documentData.type,
      data: file.version === 'original' ? documentData.initialData : documentData.data,
    });

    const filename = file.title.toLowerCase().endsWith('.pdf') ? file.title : `${file.title}.pdf`;

    return c.body(new Uint8Array(bytes), 200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(filename),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  })

  .all('/', bodyLimit({ maxSize: 2 * MEGABYTE }), async (c) => {
    const context = await resolveConnection(c);

    if (!context) {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl()}"`);

      return c.json({ error: 'invalid_token', error_description: 'Sign in to Kipnetic Sign to continue.' }, 401);
    }

    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');

      return c.json({ error: 'Method not allowed' }, 405);
    }

    const server = createAiConnectorServer(context);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);

    return transport.handleRequest(c.req.raw);
  });
