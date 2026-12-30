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
