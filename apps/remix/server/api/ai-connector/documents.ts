import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import type { AiConnectionWithAccess } from '@documenso/lib/server-only/ai-connector/ai-connections';
import { hashString } from '@documenso/lib/server-only/auth/hash';
import { cancelDocument } from '@documenso/lib/server-only/document/cancel-document';
import { deleteDocument } from '@documenso/lib/server-only/document/delete-document';
import { resendDocument } from '@documenso/lib/server-only/document/resend-document';
import { sendDocument } from '@documenso/lib/server-only/document/send-document';
import { getEmailContext } from '@documenso/lib/server-only/email/get-email-context';
import type { GetEnvelopeByIdResponse } from '@documenso/lib/server-only/envelope/get-envelope-by-id';
import { getEnvelopeById } from '@documenso/lib/server-only/envelope/get-envelope-by-id';
import { extractDerivedDocumentEmailSettings } from '@documenso/lib/types/document-email';
import type { ApiRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { getRecipientsInActiveSigningStep } from '@documenso/lib/utils/recipient-groups';
import { getRecipientsWithMissingFields } from '@documenso/lib/utils/recipients';
import { prisma } from '@documenso/prisma';
import { DocumentSigningOrder, DocumentStatus, EnvelopeType, RecipientRole, SigningStatus } from '@prisma/client';
import { match } from 'ts-pattern';

/** Who is calling, on whose behalf, and how it is written in the document's history. */
export type ConnectorContext = {
  connection: AiConnectionWithAccess;
  metadata: ApiRequestMetadata;
};

export type PendingChange = {
  action: 'send' | 'remind' | 'cancel' | 'delete';
  documentId: string;
  recipientIds: number[];
  reason?: string;
  fingerprint: string;
};

const fail = (message: string) => new AppError(AppErrorCode.INVALID_REQUEST, { message });

export const documentUrl = (teamUrl: string, id: string) =>
  `${NEXT_PUBLIC_WEBAPP_URL().replace(/\/$/, '')}/t/${teamUrl}/documents/${id}`;

/**
 * People can open their own documents from any of their teams. An app was approved for one team only.
 */
export const getTeamEnvelope = async (
  { connection: { userId, teamId } }: ConnectorContext,
  id: string,
  type: EnvelopeType,
) => {
  const envelope = await getEnvelopeById({ id: { type: 'envelopeId', id }, type, userId, teamId });

  if (envelope.teamId !== teamId) {
    throw new AppError(AppErrorCode.NOT_FOUND, { message: 'Envelope could not be found' });
  }

  return envelope;
};

export const getDocument = async (context: ConnectorContext, id: string) =>
  getTeamEnvelope(context, id, EnvelopeType.DOCUMENT);

type RecipientForDisplay = Pick<
  GetEnvelopeByIdResponse['recipients'][number],
  'id' | 'name' | 'email' | 'role' | 'signingOrder' | 'sendStatus' | 'readStatus' | 'signingStatus' | 'signedAt'
>;

/**
 * Listed field by field on purpose. A recipient also carries the token behind their signing
 * link, and an app holding that could sign as them.
 */
export const describeRecipient = (recipient: RecipientForDisplay) => ({
  recipient_id: recipient.id,
  name: recipient.name,
  email: recipient.email,
  role: recipient.role,
  signing_order: recipient.signingOrder,
  emailed: recipient.sendStatus === 'SENT',
  opened: recipient.readStatus === 'OPENED',
  signing_status: recipient.signingStatus,
  signed_at: recipient.signedAt?.toISOString() ?? null,
});

/**
 * Changes whenever anything that would be sent changes, so an old yes cannot cover it.
 * Only what moves by itself while people read and sign is left out.
 */
const fingerprintOf = async (id: string) => {
  const document = await prisma.envelope.findUniqueOrThrow({
    where: { id },
    select: {
      title: true,
      status: true,
      authOptions: true,
      formValues: true,
      documentMeta: true,
      envelopeAttachments: { orderBy: { id: 'asc' } },
      contents: { orderBy: { id: 'asc' } },
      envelopeItems: { orderBy: { id: 'asc' }, select: { id: true, title: true, order: true, documentDataId: true } },
      fields: { orderBy: { id: 'asc' }, omit: { inserted: true, customText: true } },
      recipients: {
        orderBy: { id: 'asc' },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          signingOrder: true,
          signingStatus: true,
          authOptions: true,
        },
      },
    },
  });

  return hashString(JSON.stringify(document));
};

/** Names and titles are written by others. Kept to one line so they cannot fake extra lines in a summary. */
const oneLine = (value: string) => value.replace(/[\p{C}\p{Z}]+/gu, ' ').trim();

const listPeople = (people: { name: string; email: string; role: RecipientRole }[]) =>
  people
    .map((person) => `- ${oneLine(person.name) || 'No name'} <${person.email}> (${person.role.toLowerCase()})`)
    .join('\n');

/** Whether signing emails would really go out: they can be off for one document or for everyone. */
const canEmailSigners = async (document: GetEnvelopeByIdResponse) => {
  if (!extractDerivedDocumentEmailSettings(document.documentMeta).recipientSigningRequest) {
    return false;
  }

  const { emailsDisabled } = await getEmailContext({
    emailType: 'RECIPIENT',
    source: { type: 'team', teamId: document.teamId },
    meta: document.documentMeta,
  });

  return !emailsDisabled;
};

/** The people whose turn it is, limited to the chosen ones if any were chosen. */
const pickWaiting = (document: GetEnvelopeByIdResponse, recipientIds: number[] | undefined) => {
  const isInOrder = document.documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL;

  const waiting = isInOrder
    ? getRecipientsInActiveSigningStep(document.recipients)
    : document.recipients.filter(
        (recipient) => recipient.role !== RecipientRole.CC && recipient.signingStatus === SigningStatus.NOT_SIGNED,
      );

  const notWaiting = recipientIds?.find((id) => !waiting.some((recipient) => recipient.id === id));

  if (notWaiting !== undefined) {
    throw fail(`Recipient ${notWaiting} is not on this document, has already finished, or it is not their turn yet.`);
  }

  return waiting.filter((recipient) => !recipientIds || recipientIds.includes(recipient.id));
};

type PrepareChangeOptions = {
  action: PendingChange['action'];
  documentId: string;
  recipientIds?: number[];
  reason?: string;
};

/**
 * Check that a change is possible and describe it for the person. Changes nothing.
 */
export const prepareChange = async (context: ConnectorContext, options: PrepareChangeOptions) => {
  const document = await getDocument(context, options.documentId);
  const title = `"${oneLine(document.title)}"`;

  const change = {
    action: options.action,
    documentId: document.id,
    recipientIds: [] as number[],
    reason: options.reason,
    fingerprint: await fingerprintOf(document.id),
  } satisfies PendingChange;

  return match(options.action)
    .with('send', async () => {
      if (document.status !== DocumentStatus.DRAFT) {
        throw fail(`${title} has already been sent. Use remind_recipients to email people again.`);
      }

      if (document.recipients.length === 0) {
        throw fail(`${title} has no recipients.`);
      }

      const missing = getRecipientsWithMissingFields(document.recipients, document.fields);

      if (missing.length > 0) {
        throw fail(
          `These signers have nowhere to sign:\n${listPeople(missing)}\nAdd signature fields at ${documentUrl(document.team.url, document.id)}`,
        );
      }

      const isInOrder = document.documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL;
      const isEmailed = await canEmailSigners(document);

      const how = isEmailed
        ? `They will be emailed${isInOrder ? ' one after another, in signing order' : ' now'}.`
        : 'Signing emails are turned off, so nobody will be emailed.';

      const subject = document.documentMeta?.subject ? `\nSubject: ${document.documentMeta.subject}` : '';
      const message = document.documentMeta?.message ? `\nMessage: ${document.documentMeta.message}` : '';

      return { change, summary: `Send ${title} to:\n${listPeople(document.recipients)}\n${how}${subject}${message}` };
    })
    .with('remind', async () => {
      if (document.status !== DocumentStatus.PENDING) {
        throw fail(`${title} is not waiting for signatures.`);
      }

      if (!(await canEmailSigners(document))) {
        throw fail(`Signing emails are turned off for ${title}, so nobody can be reminded.`);
      }

      const waiting = pickWaiting(document, options.recipientIds);

      if (waiting.length === 0) {
        throw fail('Nobody matching that still has to sign.');
      }

      return {
        change: { ...change, recipientIds: waiting.map((recipient) => recipient.id) },
        summary: `Email a reminder about ${title} to:\n${listPeople(waiting)}`,
      };
    })
    .with('cancel', () => {
      if (document.status !== DocumentStatus.PENDING) {
        throw fail(`${title} is not waiting for signatures, so there is nothing to cancel.`);
      }

      const reason = options.reason ? `\nReason they will see: ${options.reason}` : '';

      return {
        change,
        summary: `Cancel ${title}. Nobody will be able to sign it and this cannot be undone. These people may be emailed about it:\n${listPeople(document.recipients)}${reason}`,
      };
    })
    .with('delete', () => {
      if (document.status !== DocumentStatus.DRAFT) {
        throw fail('Only drafts can be deleted here. Use the website for anything that has been sent.');
      }

      return { change, summary: `Delete the draft ${title}. This cannot be undone.` };
    })
    .exhaustive();
};

/**
 * Carry out a change the person has agreed to, unless the document has moved on since.
 */
export const applyChange = async (context: ConnectorContext, change: PendingChange) => {
  const { connection, metadata } = context;
  const document = await getDocument(context, change.documentId);

  if ((await fingerprintOf(document.id)) !== change.fingerprint) {
    throw fail('The document changed after you were asked, so nothing was done. Ask for the change again.');
  }

  const target = {
    id: { type: 'envelopeId' as const, id: document.id },
    userId: connection.userId,
    teamId: connection.teamId,
    requestMetadata: metadata,
  };

  await match(change.action)
    .with('send', async () => sendDocument(target))
    .with('remind', async () => resendDocument({ ...target, recipients: change.recipientIds }))
    .with('cancel', async () => cancelDocument({ ...target, reason: change.reason }))
    .with('delete', async () => deleteDocument(target))
    .exhaustive();

  const done = match(change.action)
    .with('send', () => 'Sent')
    .with('remind', () => 'Reminder sent')
    .with('cancel', () => 'Cancelled')
    .with('delete', () => 'Draft deleted')
    .exhaustive();

  return { result: done, document_id: document.id, title: document.title };
};
