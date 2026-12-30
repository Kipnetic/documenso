/**
 * Kipnetic: lets the app sleep without anyone noticing.
 *
 * The app needs several hundred megabytes, so it is stopped while nothing is
 * waiting on it. This small process stays up in its place, holds any request
 * that arrives and passes it on once the app is running again, so callers see a
 * slow answer instead of an error.
 *
 * Used by `start.sh` when `NEXT_PRIVATE_IDLE_SLEEP` is "true".
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const DEFAULTS = {
  /** Quiet time needed before the app is stopped. */
  idleAfterMs: 5 * MINUTE,
  /** Longer after AI use: their confirmations and upload links live in the app's memory for up to 15 minutes. */
  idleAfterAiMs: 30 * MINUTE,
  /** How long a request is held before it is answered with "try again". */
  holdMs: 90 * SECOND,
  /** A start that takes longer than this has failed. */
  startTimeoutMs: 60 * SECOND,
  /** A wake slower than this turns sleeping off for a while. */
  slowWakeMs: 30 * SECOND,
  stayAwakeAfterTroubleMs: 7 * 24 * HOUR,
  /** Start the app at least this often, so a broken start is found before a person finds it. */
  checkEveryMs: 24 * HOUR,
  tickMs: 15 * SECOND,
  retryDelayMs: SECOND,
  maxFailedStarts: 3,
  /** This many crashes within this time means that starting it again does not help. */
  maxCrashes: 3,
  crashWindowMs: 10 * MINUTE,
};

const AI_PATH = /^\/(mcp|oauth)(\/|\?|$)/;

/** Headers about one connection only, which must not be passed along. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'expect', 'upgrade']);

const withoutHopByHop = (rawHeaders) => {
  const kept = [];

  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (!HOP_BY_HOP.has(rawHeaders[i].toLowerCase())) {
      kept.push(rawHeaders[i], rawHeaders[i + 1]);
    }
  }

  return kept;
};

const sleepFor = async (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isListening = async (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });

    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

export const createFrontDoor = ({ launch, appPort, onGiveUp: reportGiveUp, log = console.log, ...overrides }) => {
  const options = { ...DEFAULTS, ...overrides };

  /** @type {'asleep' | 'starting' | 'awake' | 'stopping'} */
  let state = 'asleep';
  let app = null;
  let starting = null;
  let isAppIdle = false;
  let isClosing = false;
  let openRequests = 0;
  let lastRequestAt = Date.now();
  let lastAiRequestAt = 0;
  let asleepSince = 0;
  let stayAwakeUntil = 0;
  let hasGivenUp = false;
  let crashes = [];

  /** The host replaces this container, and reports it, when the process ends. */
  const giveUp = (reason) => {
    if (hasGivenUp || isClosing) {
      return;
    }

    hasGivenUp = true;
    log(`[DOOR]: Giving up: ${reason}`);
    // Leaves a moment to answer the requests that are still waiting.
    setTimeout(reportGiveUp, options.retryDelayMs);
  };

  const stayAwake = (reason) => {
    stayAwakeUntil = Date.now() + options.stayAwakeAfterTroubleMs;
    log(`[DOOR]: Sleeping is off for now: ${reason}`);
  };

  const stop = async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    const exited = new Promise((resolve) => child.once('exit', resolve));
    const force = setTimeout(() => child.kill('SIGKILL'), 10 * SECOND);

    child.kill('SIGTERM');
    await exited;
    clearTimeout(force);
  };

  const startOnce = async () => {
    const child = launch();
    let hasExited = false;

    app = child;
    isAppIdle = false;

    child.on('message', (message) => {
      if (app === child && typeof message?.isIdle === 'boolean') {
        isAppIdle = message.isIdle;
      }
    });

    child.once('error', (error) => {
      hasExited = true;
      log(`[DOOR]: The app could not be started: ${error.message}`);
    });

    child.once('exit', (code, signal) => {
      hasExited = true;

      if (app === child && state === 'awake' && !isClosing) {
        const now = Date.now();

        log(`[DOOR]: The app stopped by itself (${signal ?? code})`);
        state = 'asleep';
        crashes = [...crashes.filter((at) => now - at < options.crashWindowMs), now];

        if (crashes.length >= options.maxCrashes) {
          giveUp(`the app crashed ${crashes.length} times`);
        } else {
          void wake().catch(() => {});
        }
      }
    });

    const deadline = Date.now() + options.startTimeoutMs;

    while (!hasExited && Date.now() < deadline) {
      if (await isListening(appPort)) {
        return !hasExited;
      }

      await sleepFor(100);
    }

    if (!hasExited) {
      await stop(child);
    }

    return false;
  };

  const start = async () => {
    const startedAt = Date.now();
    const isWaking = asleepSince > 0;

    for (let attempt = 1; attempt <= options.maxFailedStarts; attempt += 1) {
      if (isClosing) {
        throw new Error('Shutting down');
      }

      if (await startOnce()) {
        const tookMs = Date.now() - startedAt;

        state = 'awake';
        asleepSince = 0;
        lastRequestAt = Date.now();
        log(`[DOOR]: The app is ready after ${(tookMs / SECOND).toFixed(1)}s`);

        if (attempt > 1) {
          stayAwake(`it took ${attempt} tries to start the app`);
        } else if (isWaking && tookMs > options.slowWakeMs) {
          stayAwake('waking the app was too slow');
        }

        return;
      }

      log(`[DOOR]: Start ${attempt} of ${options.maxFailedStarts} failed`);
      await sleepFor(options.retryDelayMs);
    }

    giveUp('the app does not start');

    throw new Error('The app could not be started');
  };

  const wake = async () => {
    if (state === 'awake') {
      return;
    }

    if (hasGivenUp) {
      throw new Error('The app could not be started');
    }

    if (!starting) {
      starting = (async () => {
        if (state === 'stopping') {
          await stop(app);
        }

        state = 'starting';
        await start();
      })().finally(() => {
        starting = null;

        if (state === 'starting') {
          state = 'asleep';
        }
      });
    }

    await starting;
  };

  const goToSleep = async () => {
    const child = app;

    state = 'stopping';
    log('[DOOR]: Nothing is waiting, the app goes to sleep');
    await stop(child);

    // A request may have started a new one meanwhile.
    if (state === 'stopping' && app === child) {
      state = 'asleep';
      asleepSince = Date.now();
    }
  };

  const tick = () => {
    const now = Date.now();

    if (state === 'asleep' && asleepSince > 0 && now - asleepSince > options.checkEveryMs) {
      log('[DOOR]: Starting the app to check that it still can');
      void wake().catch(() => {});
      return;
    }

    const canSleep =
      state === 'awake' &&
      isAppIdle &&
      openRequests === 0 &&
      now > stayAwakeUntil &&
      now - lastRequestAt > options.idleAfterMs &&
      now - lastAiRequestAt > options.idleAfterAiMs;

    if (canSleep) {
      void goToSleep();
    }
  };

  const waitUntilAwake = async () => {
    let timer;

    const tooLong = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Still starting')), options.holdMs);
    });

    try {
      await Promise.race([wake(), tooLong]);
    } finally {
      clearTimeout(timer);
    }
  };

  const answerTryAgain = (request, response) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }

    const message = 'Kipnetic Sign is starting. Nothing was changed. Please try again in a few seconds.';
    const wantsPage = (request.headers.accept ?? '').includes('text/html');

    response.writeHead(503, {
      'Retry-After': '10',
      'Cache-Control': 'no-store',
      'Content-Type': wantsPage ? 'text/html; charset=utf-8' : 'application/json',
      // The rest of the request was never read.
      Connection: 'close',
    });
    response.end(
      wantsPage
        ? `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="10"><title>Starting</title><body style="font:18px system-ui;padding:3rem 1.5rem;text-align:center"><p>${message}</p></body></html>`
        : JSON.stringify({ error: 'starting', error_description: message }),
    );
  };

  /** Resolves to false if the app could not be reached, in which case nothing was sent to it. */
  const passOn = async (request, response) =>
    new Promise((resolve) => {
      let isConnected = false;
      let isAnswered = false;

      const upstream = http.request({
        host: '127.0.0.1',
        port: appPort,
        method: request.method,
        path: request.url,
        // With "close", the app would drop the connection when it refuses an upload early, losing its answer.
        headers: [...withoutHopByHop(request.rawHeaders), 'Connection', 'keep-alive'],
        agent: false,
      });

      upstream.once('socket', (socket) => {
        socket.once('connect', () => {
          isConnected = true;
          request.pipe(upstream);
        });
      });

      upstream.once('response', (answer) => {
        isAnswered = true;

        if (!request.complete) {
          // Refused before all of it was read. Take in the rest so that the caller gets to see the answer.
          request.unpipe(upstream);
          request.resume();
        }

        response.writeHead(answer.statusCode, answer.statusMessage, withoutHopByHop(answer.rawHeaders));
        answer.pipe(response);
        answer.once('error', () => response.destroy());
      });

      upstream.once('error', () => {
        if (!isConnected) {
          resolve(false);
          return;
        }

        // `answer` reports its own errors.
        if (isAnswered) {
          return;
        }

        // It may have been acted on, so it must not be sent again.
        if (!response.destroyed) {
          response.writeHead(502, { 'Content-Type': 'application/json', Connection: 'close' });
          response.end(
            JSON.stringify({ error: 'interrupted', error_description: 'Check the document before retrying.' }),
          );
        }
      });

      response.once('close', () => {
        upstream.destroy();
        resolve(true);
      });
    });

  const server = http.createServer(async (request, response) => {
    openRequests += 1;
    lastRequestAt = Date.now();

    if (AI_PATH.test(request.url)) {
      lastAiRequestAt = lastRequestAt;
    }

    response.once('close', () => {
      openRequests -= 1;
      lastRequestAt = Date.now();
    });

    try {
      await waitUntilAwake();

      if (response.destroyed || (await passOn(request, response))) {
        return;
      }

      // The app ended a moment ago and this has not been noticed yet.
      await sleepFor(options.retryDelayMs);
      await waitUntilAwake();

      if (!response.destroyed && !(await passOn(request, response))) {
        answerTryAgain(request, response);
      }
    } catch {
      answerTryAgain(request, response);
    }
  });

  const ticker = setInterval(tick, options.tickMs);

  return {
    server,
    wake,
    getState: () => state,
    close: async () => {
      isClosing = true;
      clearInterval(ticker);

      const closed = new Promise((resolve) => server.close(resolve));

      server.closeIdleConnections();
      await Promise.race([closed, sleepFor(5 * SECOND)]);

      if (app) {
        await stop(app);
      }

      // Lets requests that were still waiting be told to try again.
      await starting?.catch(() => {});
      await sleepFor(50);
      server.closeAllConnections();
    },
  };
};

/** Node only saves the compiled code on a normal exit, which being told to stop is not. */
const EXIT_CLEANLY = 'data:text/javascript,process.once("SIGTERM",()=>process.exit(0))';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number.parseInt(process.env.PORT || '3000', 10);
  const appPort = port + 1;

  const door = createFrontDoor({
    appPort,
    launch: () =>
      spawn(process.execPath, ['--import', EXIT_CLEANLY, 'build/server/main.js'], {
        env: {
          ...process.env,
          PORT: String(appPort),
          // Compiled code from earlier runs, which makes waking about three times faster.
          NODE_COMPILE_CACHE: path.join(os.tmpdir(), 'kipnetic-sign-compiled'),
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      }),
    onGiveUp: () => process.exit(1),
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => void door.close().then(() => process.exit(0)));
  }

  door.server.listen(port);
  void door.wake().catch(() => {});
}
