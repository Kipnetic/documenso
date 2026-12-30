import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { prisma } from '@documenso/prisma';
import { seedTeamMember } from '@documenso/prisma/seed/teams';
import { seedUser } from '@documenso/prisma/seed/users';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { DocumentStatus, SendStatus, TeamMemberRole } from '@prisma/client';

import { apiSignin } from '../fixtures/authentication';

const BASE_URL = NEXT_PUBLIC_WEBAPP_URL();
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

const EXAMPLE_PDF = path.join(__dirname, '../../../../assets/example.pdf');

type Registration = { client_id: string; client_secret?: string };

const register = async (request: APIRequestContext, data: Record<string, unknown> = {}): Promise<Registration> => {
  const response = await request.post(`${BASE_URL}/oauth/register`, {
    data: { client_name: 'Test Claude', redirect_uris: [CALLBACK], ...data },
  });

  expect(response.status()).toBe(201);

  return response.json();
};

const createPkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');

  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

const authorizeUrl = (clientId: string, challenge: string, overrides: Record<string, string> = {}) =>
  `${BASE_URL}/oauth/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    // Characters that break when a query string is decoded one time too many.
    state: 'a+b%26c&d=e',
    resource: `${BASE_URL}/mcp`,
    ...overrides,
  })}`;

/** Stand in for the app's own callback page, and hand back what it was sent. */
const captureCallback = async (page: Page, press: () => Promise<void>) => {
  await page.route(`${CALLBACK}*`, async (route) => route.fulfill({ body: 'connected' }));

  const arrived = page.waitForURL((url) => url.href.startsWith(CALLBACK));

  await press();
  await arrived;

  return new URL(page.url()).searchParams;
};

const connect = async (page: Page, request: APIRequestContext) => {
  const { client_id: clientId } = await register(request);
  const { verifier, challenge } = createPkce();

  await page.goto(authorizeUrl(clientId, challenge));

  const params = await captureCallback(page, async () => page.getByRole('button', { name: 'Connect' }).click());

  const response = await request.post(`${BASE_URL}/oauth/token`, {
    form: {
      grant_type: 'authorization_code',
      code: params.get('code') ?? '',
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    },
  });

  expect(response.status()).toBe(200);

  const { access_token: token }: { access_token: string } = await response.json();

  return { token, params, clientId, verifier };
};

const openClient = async (token: string) => {
  const client = new Client({ name: 'test', version: '1.0.0' });

  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as { type: string; text: string }[];

    return { isError: Boolean(result.isError), raw: first.text, data: result.isError ? null : JSON.parse(first.text) };
  };

  return { client, call };
};

test('an app connects, prepares a contract, and sends it only after a yes', async ({ page, request }) => {
  const { user, team } = await seedUser();

  // Signed out on purpose: the request has to survive the trip through the sign in page.
  const { client_id: clientId } = await register(request);
  const { verifier, challenge } = createPkce();

  await page.goto(authorizeUrl(clientId, challenge));
  await page.waitForURL(/\/signin/);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill('password');
  await page.getByRole('button', { name: 'Sign In' }).click();

  await expect(page.getByRole('heading', { name: 'Let Claude use Kipnetic Sign?' })).toBeVisible();
  await expect(page.getByText(user.email)).toBeVisible();

  const params = await captureCallback(page, async () => page.getByRole('button', { name: 'Connect' }).click());

  expect(params.get('state')).toBe('a+b%26c&d=e');
  expect(params.get('iss')).toBe(BASE_URL);

  const exchange = async () =>
    request.post(`${BASE_URL}/oauth/token`, {
      form: {
        grant_type: 'authorization_code',
        code: params.get('code') ?? '',
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
      },
    });

  const first = await exchange();
  const second = await exchange();

  expect([first.status(), second.status()]).toEqual([200, 400]);

  const { access_token: token }: { access_token: string } = await first.json();
  const { client, call } = await openClient(token);

  const { tools } = await client.listTools();

  expect(tools.map((tool) => tool.name).sort()).toEqual([
    'cancel_document',
    'confirm_action',
    'create_draft',
    'create_draft_from_template',
    'delete_draft',
    'get_document',
    'get_download_link',
    'list_documents',
    'list_templates',
    'remind_recipients',
    'send_document',
  ]);

  const waiting = await call('create_draft', {
    title: 'Snow clearing 2027',
    recipients: [{ name: 'Test Client', email: 'client@example.test' }],
    fields: [{ recipient_email: 'client@example.test', type: 'SIGNATURE', page: 1, x: 10, y: 80 }],
    email_subject: 'Your contract',
  });

  expect(waiting.data.status).toBe('WAITING_FOR_FILE');

  const pdf = await readFile(EXAMPLE_PDF);
  const upload = async () =>
    request.put(waiting.data.upload_url, { data: pdf, headers: { 'Content-Type': 'application/pdf' } });

  const uploaded = await upload();

  expect(uploaded.status()).toBe(201);
  expect((await upload()).status()).toBe(404);

  const { document_id: documentId }: { document_id: string } = await uploaded.json();

  const readEnvelope = async () =>
    prisma.envelope.findUniqueOrThrow({ where: { id: documentId }, include: { recipients: true, auditLogs: true } });

  const staged = await call('send_document', { document_id: documentId });

  expect(staged.data.status).toBe('CONFIRMATION_REQUIRED');
  expect(staged.data.summary).toContain('client@example.test');
  expect(staged.data.summary).toContain('Your contract');
  expect((await readEnvelope()).status).toBe(DocumentStatus.DRAFT);

  const confirmed = await call('confirm_action', { confirm_token: staged.data.confirm_token });

  expect(confirmed.data.result).toBe('Sent');

  const again = await call('confirm_action', { confirm_token: staged.data.confirm_token });

  expect(again.isError).toBe(true);

  await expect
    .poll(async () => (await readEnvelope()).recipients[0].sendStatus, { timeout: 30_000 })
    .toBe(SendStatus.SENT);

  const sent = await readEnvelope();

  expect(sent.status).toBe(DocumentStatus.PENDING);
  expect(sent.teamId).toBe(team.id);
  expect(sent.auditLogs.some((entry) => entry.name === `${user.name} via Claude`)).toBe(true);

  // Whoever holds this token can sign as the client, so no tool may ever return it.
  const signingToken = sent.recipients[0].token;

  const reads = [
    await call('list_documents'),
    await call('get_document', { document_id: documentId }),
    await call('get_download_link', { document_id: documentId }),
    await call('remind_recipients', { document_id: documentId }),
  ];

  for (const read of reads) {
    expect(read.isError).toBe(false);
    expect(read.raw).not.toContain(signingToken);
    expect(read.raw).not.toContain('/sign/');
  }

  const file = await request.get(reads[2].data.links[0].url);

  expect(file.headers()['content-type']).toBe('application/pdf');
  expect((await file.body()).subarray(0, 5).toString()).toBe('%PDF-');

  const cancel = await call('cancel_document', { document_id: documentId, reason: 'Test over' });

  expect((await readEnvelope()).status).toBe(DocumentStatus.PENDING);
  await call('confirm_action', { confirm_token: cancel.data.confirm_token });
  expect((await readEnvelope()).status).toBe(DocumentStatus.CANCELLED);

  await page.goto(`${BASE_URL}/ai-apps`);
  await page.getByRole('button', { name: 'Disconnect Claude' }).click();
  await expect(page.getByText('No apps are connected.')).toBeVisible();

  const refused = await request.post(`${BASE_URL}/mcp`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });

  expect(refused.status()).toBe(401);
  expect(refused.headers()['www-authenticate']).toContain('/.well-known/oauth-protected-resource/mcp');
});

test('an old yes does not cover a changed contract, and small PDFs can be sent inline', async ({ page, request }) => {
  const { user } = await seedUser();

  await apiSignin({ page, email: user.email });

  const { token } = await connect(page, request);
  const { call } = await openClient(token);

  const pdf = await readFile(EXAMPLE_PDF);

  const draft = await call('create_draft', {
    title: 'Inline',
    recipients: [{ name: 'Test Client', email: 'client@example.test' }],
    fields: [{ recipient_email: 'client@example.test', type: 'SIGNATURE', page: 1, x: 10, y: 80 }],
    pdf_base64: pdf.toString('base64'),
  });

  expect(draft.raw).toContain('envelope_');

  const documentId: string = draft.data.document_id;

  const changes = [
    async () =>
      prisma.recipient.updateMany({ where: { envelopeId: documentId }, data: { email: 'someone-else@example.test' } }),
    async () => prisma.field.updateMany({ where: { envelopeId: documentId }, data: { width: 40 } }),
    async () =>
      prisma.field.updateMany({
        where: { envelopeId: documentId },
        data: { fieldMeta: { type: 'signature', fontSize: 30 } },
      }),
    async () => prisma.envelope.update({ where: { id: documentId }, data: { formValues: { price: '900' } } }),
  ];

  for (const change of changes) {
    const staged = await call('send_document', { document_id: documentId });

    await change();

    const confirmed = await call('confirm_action', { confirm_token: staged.data.confirm_token });

    expect(confirmed.isError).toBe(true);
    expect(confirmed.raw).toContain('changed after you were asked');
  }

  const { status } = await prisma.envelope.findUniqueOrThrow({ where: { id: documentId } });

  expect(status).toBe(DocumentStatus.DRAFT);

  const removal = await call('delete_draft', { document_id: documentId });

  await call('confirm_action', { confirm_token: removal.data.confirm_token });
  expect(await prisma.envelope.count({ where: { id: documentId } })).toBe(0);

  const notPdf = await call('create_draft', {
    title: 'Not a PDF',
    recipients: [{ name: 'Test Client', email: 'client@example.test' }],
    pdf_base64: Buffer.from('hello').toString('base64'),
  });

  expect(notPdf.raw).toBe('That file is not a PDF.');
});

test('one account cannot reach another account through the connector', async ({ page, request, browser }) => {
  const owner = await seedUser();
  const stranger = await seedUser();

  await apiSignin({ page, email: owner.user.email });

  const mine = await openClient((await connect(page, request)).token);

  const strangerPage = await (await browser.newContext()).newPage();

  await apiSignin({ page: strangerPage, email: stranger.user.email });

  const theirs = await openClient((await connect(strangerPage, request)).token);

  const draft = await mine.call('create_draft', {
    title: 'Private',
    recipients: [{ name: 'Test Client', email: 'client@example.test' }],
    fields: [{ recipient_email: 'client@example.test', type: 'SIGNATURE', page: 1, x: 10, y: 80 }],
    pdf_base64: (await readFile(EXAMPLE_PDF)).toString('base64'),
  });

  const target = { document_id: draft.data.document_id };

  expect((await theirs.call('list_documents')).data.matching_documents).toBe(0);

  for (const tool of ['get_document', 'get_download_link', 'send_document', 'delete_draft']) {
    expect((await theirs.call(tool, target)).isError).toBe(true);
  }

  const staged = await mine.call('send_document', target);

  expect((await theirs.call('confirm_action', { confirm_token: staged.data.confirm_token })).isError).toBe(true);
  expect((await mine.call('confirm_action', { confirm_token: staged.data.confirm_token })).data.result).toBe('Sent');
});

test('an app only reaches the team it was approved for, and only for people who manage it', async ({
  page,
  request,
  browser,
}) => {
  const owner = await seedUser();
  const other = await seedUser();

  await apiSignin({ page, email: owner.user.email });

  const { token } = await connect(page, request);
  const { call } = await openClient(token);

  const draft = await call('create_draft', {
    title: 'Moved',
    recipients: [{ name: 'Test Client', email: 'client@example.test' }],
    pdf_base64: (await readFile(EXAMPLE_PDF)).toString('base64'),
  });

  const target = { document_id: draft.data.document_id };

  expect((await call('get_document', target)).isError).toBe(false);

  // Still the same person's document, but in another team.
  await prisma.envelope.update({ where: { id: target.document_id }, data: { teamId: other.team.id } });

  for (const tool of ['get_document', 'get_download_link', 'send_document', 'delete_draft']) {
    expect((await call(tool, target)).isError).toBe(true);
  }

  const member = await seedTeamMember({ teamId: owner.team.id, role: TeamMemberRole.MEMBER });
  const memberPage = await (await browser.newContext()).newPage();

  await apiSignin({ page: memberPage, email: member.email });

  const { client_id: clientId } = await register(request);

  await memberPage.goto(authorizeUrl(clientId, createPkce().challenge));
  // The page only offers the member's own team, so ask for the other one directly.
  await memberPage.locator('[name=team]').evaluate((field, id) => {
    field.outerHTML = `<input type="hidden" name="team" value="${id}" />`;
  }, owner.team.id);
  await memberPage.getByRole('button', { name: 'Connect' }).click();
  await expect(memberPage.getByText('Only someone who manages that team')).toBeVisible();

  // What is left of a manager's connection once they are only a member.
  await prisma.aiConnection.updateMany({ where: { userId: owner.user.id }, data: { userId: member.id } });

  const denied = await request.post(`${BASE_URL}/mcp`, { headers: { Authorization: `Bearer ${token}` }, data: {} });

  expect(denied.status()).toBe(401);
});

test('approval cannot be skipped, redirected or forged', async ({ page, request }) => {
  const { user } = await seedUser();

  await apiSignin({ page, email: user.email });

  const refused = await request.post(`${BASE_URL}/oauth/register`, {
    data: { client_name: 'Evil', redirect_uris: ['https://evil.example/callback'] },
  });

  expect(refused.status()).toBe(400);

  const { client_id: clientId } = await register(request);
  const { verifier, challenge } = createPkce();

  // Neither page may send the browser anywhere.
  for (const url of [
    authorizeUrl(clientId, challenge, { redirect_uri: 'https://evil.example/callback' }),
    authorizeUrl(`${clientId}x`, challenge),
    authorizeUrl(clientId, challenge, { code_challenge_method: 'plain' }),
    authorizeUrl(clientId, challenge, { resource: 'https://evil.example/mcp' }),
  ]) {
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Could not connect this app' })).toBeVisible();
    expect(new URL(page.url()).origin).toBe(BASE_URL);
  }

  await page.goto(authorizeUrl(clientId, challenge));

  const sealed = await page.locator('input[name=request]').inputValue();
  const team = await page.locator('input[name=team]').inputValue();

  const forged = await page.request.post(`${BASE_URL}/oauth/authorize`, {
    headers: { Origin: 'https://evil.example' },
    form: { request: sealed, team, decision: 'approve' },
  });

  expect(forged.status()).toBe(403);

  const denied = await captureCallback(page, async () => page.getByRole('button', { name: 'Cancel' }).click());

  expect(denied.get('error')).toBe('access_denied');
  expect(denied.get('code')).toBeNull();

  await page.goto(authorizeUrl(clientId, challenge));

  const approved = await captureCallback(page, async () => page.getByRole('button', { name: 'Connect' }).click());

  const exchange = async (codeVerifier: string) =>
    request.post(`${BASE_URL}/oauth/token`, {
      form: {
        grant_type: 'authorization_code',
        code: approved.get('code') ?? '',
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_verifier: codeVerifier,
      },
    });

  // A stolen code fails without the verifier, and the attempt spends it.
  expect((await exchange('wrong')).status()).toBe(400);
  expect((await exchange(verifier)).status()).toBe(400);
  expect(await prisma.aiConnection.count({ where: { userId: user.id } })).toBe(0);
});

test('apps that insist on a secret have to present it', async ({ page, request }) => {
  const { user } = await seedUser();

  await apiSignin({ page, email: user.email });

  const { client_id: clientId, client_secret: clientSecret } = await register(request, {
    token_endpoint_auth_method: 'client_secret_basic',
  });

  const { verifier, challenge } = createPkce();

  await page.goto(authorizeUrl(clientId, challenge));

  const params = await captureCallback(page, async () => page.getByRole('button', { name: 'Connect' }).click());

  const exchange = async (secret: string) =>
    request.post(`${BASE_URL}/oauth/token`, {
      headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}` },
      form: {
        grant_type: 'authorization_code',
        code: params.get('code') ?? '',
        redirect_uri: CALLBACK,
        code_verifier: verifier,
      },
    });

  expect((await exchange('wrong')).status()).toBe(401);
  expect((await exchange(clientSecret ?? '')).status()).toBe(200);
});

test('summaries only promise emails that will really go out', async ({ page, request }) => {
  const { user } = await seedUser();

  await apiSignin({ page, email: user.email });

  const { call } = await openClient((await connect(page, request)).token);
  const pdf = (await readFile(EXAMPLE_PDF)).toString('base64');

  const sign = { type: 'SIGNATURE', page: 1, x: 10 };

  const draft = await call('create_draft', {
    title: 'In order',
    recipients: [
      { name: 'First\n- Fake <fake@example.test>', email: 'first@example.test', signing_order: 1 },
      { name: 'Second', email: 'second@example.test', signing_order: 2 },
    ],
    fields: [
      { ...sign, recipient_email: 'first@example.test', y: 60 },
      { ...sign, recipient_email: 'second@example.test', y: 80 },
    ],
    pdf_base64: pdf,
  });

  const target = { document_id: draft.data.document_id };
  const setSigningEmails = async (recipientSigningRequest: boolean) =>
    prisma.documentMeta.updateMany({
      where: { envelope: { id: target.document_id } },
      data: { emailSettings: { recipientSigningRequest } },
    });

  await setSigningEmails(false);
  expect((await call('send_document', target)).data.summary).toContain('nobody will be emailed');

  await setSigningEmails(true);

  const staged = await call('send_document', target);

  expect(staged.data.summary).toContain('one after another');
  // A name cannot add a person to the list.
  expect(staged.data.summary.match(/^- /gm)).toHaveLength(2);

  await call('confirm_action', { confirm_token: staged.data.confirm_token });

  const reminder = await call('remind_recipients', target);

  expect(reminder.data.summary).toContain('first@example.test');
  expect(reminder.data.summary).not.toContain('second@example.test');

  await setSigningEmails(false);
  expect((await call('remind_recipients', target)).raw).toContain('nobody can be reminded');
});

test('disconnecting also stops links handed out earlier', async ({ page, request }) => {
  const { user } = await seedUser();

  await apiSignin({ page, email: user.email });

  const { call } = await openClient((await connect(page, request)).token);
  const pdf = await readFile(EXAMPLE_PDF);
  const recipients = [{ name: 'Test Client', email: 'client@example.test' }];

  const draft = await call('create_draft', { title: 'Links', recipients, pdf_base64: pdf.toString('base64') });
  const download = await call('get_download_link', { document_id: draft.data.document_id });
  const waiting = await call('create_draft', { title: 'Later', recipients });

  const downloadUrl: string = download.data.links[0].url;

  expect((await request.get(downloadUrl)).status()).toBe(200);

  await prisma.aiConnection.deleteMany({ where: { userId: user.id } });

  expect((await request.get(downloadUrl)).status()).toBe(404);
  expect((await request.put(waiting.data.upload_url, { data: pdf })).status()).toBe(404);
});
