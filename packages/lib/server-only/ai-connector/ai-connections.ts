import crypto from 'node:crypto';

import { prisma } from '@documenso/prisma';

import { TEAM_MEMBER_ROLE_PERMISSIONS_MAP } from '../../constants/teams';
import { nanoid } from '../../universal/id';
import { buildTeamWhereQuery } from '../../utils/teams';
import { hashString } from '../auth/hash';
import { safeEqual } from './signed-value';

const CODE_TTL_MS = 5 * 60_000;
const LAST_USED_AT_UPDATE_INTERVAL_MS = 60_000;

/** Same rule as API tokens: only people who manage a team may give an app access to it. */
const findManagedTeam = async (teamId: number, userId: number) =>
  prisma.team.findFirst({
    where: buildTeamWhereQuery({ teamId, userId, roles: TEAM_MEMBER_ROLE_PERMISSIONS_MAP['MANAGE_TEAM'] }),
    select: { id: true },
  });

type CreateAiConnectionCodeOptions = {
  userId: number;
  teamId: number;
  name: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
};

/**
 * Record an approval and return the one time code the app swaps for its access.
 */
export const createAiConnectionCode = async (options: CreateAiConnectionCodeOptions) => {
  const team = await findManagedTeam(options.teamId, options.userId);

  if (!team) {
    return null;
  }

  // Approvals the app never came back for.
  await prisma.aiConnection.deleteMany({
    where: { tokenHash: null, codeExpiresAt: { lt: new Date() } },
  });

  const code = nanoid(48);

  await prisma.aiConnection.create({
    data: {
      userId: options.userId,
      teamId: team.id,
      name: options.name,
      clientIdHash: hashString(options.clientId),
      redirectUri: options.redirectUri,
      codeHash: hashString(code),
      codeChallenge: options.codeChallenge,
      codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });

  return code;
};

type ExchangeAiConnectionCodeOptions = {
  code: string;
  clientId: string;
  redirectUri: string | undefined;
  codeVerifier: string;
};

/**
 * Swap a code for an access token. The code is spent by the first attempt, right or wrong.
 */
export const exchangeAiConnectionCode = async (options: ExchangeAiConnectionCodeOptions) => {
  const codeHash = hashString(options.code);

  const connection = await prisma.aiConnection.findUnique({ where: { codeHash } });

  if (!connection) {
    return null;
  }

  const challenge = crypto.createHash('sha256').update(options.codeVerifier).digest('base64url');

  const isValid =
    connection.tokenHash === null &&
    connection.codeExpiresAt !== null &&
    connection.codeExpiresAt > new Date() &&
    connection.codeChallenge !== null &&
    safeEqual(challenge, connection.codeChallenge) &&
    connection.clientIdHash === hashString(options.clientId) &&
    connection.redirectUri === options.redirectUri;

  if (!isValid) {
    await prisma.aiConnection.deleteMany({ where: { id: connection.id, tokenHash: null } });

    return null;
  }

  const token = `ai_${nanoid(48)}`;

  // Matching on the code again means only one of two simultaneous attempts can win.
  const { count } = await prisma.aiConnection.updateMany({
    where: { id: connection.id, codeHash, tokenHash: null },
    data: { tokenHash: hashString(token), codeHash: null, codeChallenge: null, codeExpiresAt: null },
  });

  return count === 1 ? token : null;
};

const findUsableConnection = async (where: { tokenHash: string } | { id: string }) => {
  const connection = await prisma.aiConnection.findUnique({
    where,
    include: {
      user: { select: { id: true, name: true, email: true, disabled: true } },
      team: { select: { id: true, name: true, url: true } },
    },
  });

  if (!connection || connection.tokenHash === null || connection.user.disabled) {
    return null;
  }

  // Someone who left the team, or no longer manages it, loses the app's access to it too.
  const team = await findManagedTeam(connection.teamId, connection.userId);

  return team ? connection : null;
};

export const getAiConnectionByToken = async (token: string) => {
  if (!token.startsWith('ai_')) {
    return null;
  }

  const connection = await findUsableConnection({ tokenHash: hashString(token) });

  if (!connection) {
    return null;
  }

  const isStale =
    !connection.lastUsedAt || connection.lastUsedAt.getTime() + LAST_USED_AT_UPDATE_INTERVAL_MS < Date.now();

  if (isStale) {
    await prisma.aiConnection.updateMany({ where: { id: connection.id }, data: { lastUsedAt: new Date() } });
  }

  return connection;
};

/** For links handed out earlier, which must stop working once the app is disconnected. */
export const isAiConnectionActive = async (id: string) => (await findUsableConnection({ id })) !== null;

export type AiConnectionWithAccess = NonNullable<Awaited<ReturnType<typeof getAiConnectionByToken>>>;

export const findAiConnections = async (userId: number) =>
  prisma.aiConnection.findMany({
    where: { userId, tokenHash: { not: null } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, name: true, redirectUri: true, createdAt: true, lastUsedAt: true },
  });

export const deleteAiConnection = async ({ id, userId }: { id: string; userId: number }) =>
  prisma.aiConnection.deleteMany({ where: { id, userId } });

export const deleteAiConnectionByToken = async (token: string) =>
  prisma.aiConnection.deleteMany({ where: { tokenHash: hashString(token) } });
