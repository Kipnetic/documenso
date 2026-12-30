import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  envelopeFindFirst: vi.fn(),
  backgroundJobFindFirst: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('@documenso/prisma', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@documenso/prisma')>()),
  prisma: {
    envelope: { findFirst: db.envelopeFindFirst },
    backgroundJob: { findFirst: db.backgroundJobFindFirst },
    $disconnect: db.disconnect,
  },
}));

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Row = Record<string, unknown>;

/**
 * Applies the subset of Prisma's `where` syntax the idle check uses, so that the
 * tests exercise which documents count as active and not just the plumbing.
 * Throws on anything it does not know instead of silently matching.
 */
const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, condition]) => {
    if (key === 'OR' && Array.isArray(condition)) {
      return condition.some((option: Row) => matches(row, option));
    }

    if (!(key in row)) {
      throw new Error(`Test row has no "${key}"`);
    }

    const value = row[key];

    if (condition === null || typeof condition !== 'object') {
      return value === condition;
    }

    if ('gte' in condition && condition.gte instanceof Date) {
      return value instanceof Date && value >= condition.gte;
    }

    throw new Error(`Unsupported condition on "${key}"`);
  });

const storeEnvelope = (envelope: Row) => {
  const row = { id: 'envelope_1', type: 'DOCUMENT', deletedAt: null, completedAt: null, ...envelope };

  db.envelopeFindFirst.mockImplementation(async ({ where }: { where: Row }) =>
    Promise.resolve(matches(row, where) ? row : null),
  );
};

const startProvider = async () => {
  vi.resetModules();

  const { LocalJobProvider } = await import('./local');
  const provider = LocalJobProvider.getInstance();

  provider.defineJob({
    id: 'internal.test-sweep',
    name: 'Test Sweep',
    version: '1.0.0',
    // Never due during a test, only registered so that the poller starts.
    trigger: { name: 'internal.test-sweep', cron: '0 0 1 1 *' },
    handler: async () => Promise.resolve(),
  });

  provider.startCron();

  return provider;
};

describe('LocalJobProvider idle sleep', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-06-15T12:00:00Z') });
    vi.stubEnv('NEXT_PRIVATE_IDLE_SLEEP', 'true');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    db.envelopeFindFirst.mockReset().mockResolvedValue(null);
    db.backgroundJobFindFirst.mockReset().mockResolvedValue(null);
    db.disconnect.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('goes completely quiet once idle with nothing active', async () => {
    await startProvider();
    await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);

    expect(db.disconnect).toHaveBeenCalledTimes(1);

    const queriesWhenPaused = db.envelopeFindFirst.mock.calls.length;

    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);

    expect(db.envelopeFindFirst).toHaveBeenCalledTimes(queriesWhenPaused);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not pause before the idle window has passed', async () => {
    await startProvider();
    await vi.advanceTimersByTimeAsync(4 * MINUTE_MS);

    expect(db.envelopeFindFirst).toHaveBeenCalled();
    expect(db.disconnect).not.toHaveBeenCalled();
  });

  it('stays awake, sending traffic every minute, while a document is active', async () => {
    db.envelopeFindFirst.mockResolvedValue({ id: 'envelope_1' });

    await startProvider();
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE_MS);

    expect(db.disconnect).not.toHaveBeenCalled();
    expect(db.envelopeFindFirst.mock.calls.length).toBeGreaterThanOrEqual(3 * 60);
  });

  it('stays awake for as long as a document is waiting on a signature', async () => {
    storeEnvelope({ status: 'PENDING' });

    await startProvider();
    await vi.advanceTimersByTimeAsync(48 * HOUR_MS);

    expect(db.disconnect).not.toHaveBeenCalled();
  });

  it('stays awake for a day after a document is completed, then sleeps', async () => {
    storeEnvelope({ status: 'COMPLETED', completedAt: new Date() });

    await startProvider();
    await vi.advanceTimersByTimeAsync(23 * HOUR_MS);

    expect(db.disconnect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);

    expect(db.disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a draft', { status: 'DRAFT' }],
    ['a rejected document', { status: 'REJECTED' }],
    ['a deleted document', { status: 'PENDING', deletedAt: new Date('2026-06-01T00:00:00Z') }],
    ['a template', { status: 'PENDING', type: 'TEMPLATE' }],
  ])('sleeps when all there is is %s', async (_, envelope) => {
    storeEnvelope(envelope);

    await startProvider();
    await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);

    expect(db.disconnect).toHaveBeenCalledTimes(1);
  });

  it('stays awake while a background job is unfinished', async () => {
    db.backgroundJobFindFirst.mockResolvedValue({ id: 'job_1' });

    await startProvider();
    await vi.advanceTimersByTimeAsync(30 * MINUTE_MS);

    expect(db.disconnect).not.toHaveBeenCalled();
  });

  it('stays awake when the check fails', async () => {
    db.envelopeFindFirst.mockRejectedValue(new Error('database unavailable'));

    await startProvider();
    await vi.advanceTimersByTimeAsync(30 * MINUTE_MS);

    expect(db.disconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('resumes polling on the next request', async () => {
    const provider = await startProvider();
    await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);

    expect(vi.getTimerCount()).toBe(0);

    const queriesWhenPaused = db.envelopeFindFirst.mock.calls.length;

    db.envelopeFindFirst.mockResolvedValue({ id: 'envelope_1' });
    provider.notifyActivity();
    provider.notifyActivity();

    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);

    expect(db.envelopeFindFirst.mock.calls.length).toBeGreaterThan(queriesWhenPaused);
  });

  it('tells the front door when it is idle, and when it is not', async () => {
    const send = vi.fn();
    const originalSend = process.send;

    process.send = send;

    try {
      const provider = await startProvider();

      await vi.advanceTimersByTimeAsync(4 * MINUTE_MS);
      expect(send).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3 * MINUTE_MS);
      expect(send.mock.calls).toEqual([[{ isIdle: true }]]);

      provider.notifyActivity();
      expect(send).toHaveBeenLastCalledWith({ isIdle: false });

      // A request during the pause wins, so nothing may claim to be idle after it.
      send.mockClear();
      db.disconnect.mockImplementationOnce(async () => {
        provider.notifyActivity();

        return Promise.resolve();
      });
      await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);
      expect(send.mock.calls).toEqual([[{ isIdle: false }]]);
    } finally {
      process.send = originalSend;
    }
  });

  it('keeps a single poller when a request arrives while pausing', async () => {
    const provider = await startProvider();

    db.disconnect.mockImplementation(async () => {
      provider.notifyActivity();

      return Promise.resolve();
    });

    await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);

    expect(db.disconnect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('releases the connections again after a health check wakes it', async () => {
    const provider = await startProvider();
    await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);

    provider.notifyAutomatedRequest();
    await vi.advanceTimersByTimeAsync(7 * MINUTE_MS);

    expect(db.disconnect).toHaveBeenCalledTimes(2);
  });

  it('does not count automated requests as use', async () => {
    const provider = await startProvider();

    for (let minute = 0; minute < 7; minute += 1) {
      provider.notifyAutomatedRequest();
      await vi.advanceTimersByTimeAsync(MINUTE_MS);
    }

    expect(db.disconnect).toHaveBeenCalled();
  });

  it('counts a request received during the check', async () => {
    const provider = await startProvider();

    db.envelopeFindFirst.mockImplementation(async () => {
      provider.notifyActivity();

      return Promise.resolve(null);
    });

    await vi.advanceTimersByTimeAsync(30 * MINUTE_MS);

    expect(db.disconnect).not.toHaveBeenCalled();
  });

  it('never pauses unless enabled', async () => {
    vi.stubEnv('NEXT_PRIVATE_IDLE_SLEEP', '');

    await startProvider();
    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);

    expect(db.envelopeFindFirst).not.toHaveBeenCalled();
    expect(db.disconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });
});
