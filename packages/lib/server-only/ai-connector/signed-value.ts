import crypto from 'node:crypto';

import { env } from '../../utils/env';

const sign = (purpose: string, body: string) => {
  const key = env('NEXT_PRIVATE_ENCRYPTION_KEY');

  if (!key) {
    throw new Error('Missing NEXT_PRIVATE_ENCRYPTION_KEY');
  }

  return crypto.createHmac('sha256', key).update(`ai-connector:${purpose}:${body}`).digest('base64url');
};

export const safeEqual = (a: string, b: string) => {
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();

  return crypto.timingSafeEqual(left, right);
};

/**
 * Pack a value so it can be handed out and trusted when it comes back. The value is
 * signed, not secret. `purpose` stops one kind being replayed as another.
 */
export const sealValue = (purpose: string, value: unknown): string => {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url');

  return `${body}.${sign(purpose, body)}`;
};

export const openValue = (purpose: string, sealed: string): unknown => {
  const [body, signature, ...rest] = sealed.split('.');

  if (!body || !signature || rest.length > 0 || !safeEqual(signature, sign(purpose, body))) {
    return null;
  }

  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
};

/** The secret for apps that insist on having one. Derived, so nothing is stored. */
export const deriveClientSecret = (clientId: string) => sign('client-secret', clientId);
