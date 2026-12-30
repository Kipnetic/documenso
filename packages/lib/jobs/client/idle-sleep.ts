import { prisma } from '@documenso/prisma';
import { BackgroundJobStatus, DocumentStatus, EnvelopeType } from '@prisma/client';

import { env } from '../../utils/env';

const MINUTE_MS = 60_000;

/**
 * How long the instance must go without a request before it may go quiet.
 */
export const IDLE_AFTER_MS = 5 * MINUTE_MS;

/**
 * Recipients are emailed a link to the finished document, so keep the instance
 * responsive for a day after completion.
 */
export const COMPLETED_GRACE_MS = 24 * 60 * MINUTE_MS;

/**
 * Jobs which have not been touched for this long are considered abandoned (e.g.
 * the process was killed mid-run) and must not keep the instance awake forever.
 */
export const UNFINISHED_JOB_WINDOW_MS = 60 * MINUTE_MS;

/**
 * Hosts such as Railway stop a container once it sends no outbound traffic for
 * a few minutes. The cron poller and the open database connections prevent that,
 * so when this is enabled the local job provider goes quiet while there is no
 * signing in progress.
 */
export const isIdleSleepEnabled = () => env('NEXT_PRIVATE_IDLE_SLEEP') === 'true';

/**
 * Whether there is anything a recipient or a background job still depends on.
 *
 * The query itself is also what keeps the instance awake: it is outbound traffic
 * on every poll for as long as a document is waiting on a signature.
 */
export const hasActiveSigningWork = async (now: Date = new Date()): Promise<boolean> => {
  const activeEnvelope = await prisma.envelope.findFirst({
    where: {
      type: EnvelopeType.DOCUMENT,
      deletedAt: null,
      OR: [
        { status: DocumentStatus.PENDING },
        {
          status: DocumentStatus.COMPLETED,
          completedAt: { gte: new Date(now.getTime() - COMPLETED_GRACE_MS) },
        },
      ],
    },
    select: { id: true },
  });

  if (activeEnvelope) {
    return true;
  }

  const unfinishedJob = await prisma.backgroundJob.findFirst({
    where: {
      status: { in: [BackgroundJobStatus.PENDING, BackgroundJobStatus.PROCESSING] },
      updatedAt: { gte: new Date(now.getTime() - UNFINISHED_JOB_WINDOW_MS) },
    },
    select: { id: true },
  });

  return unfinishedJob !== null;
};
