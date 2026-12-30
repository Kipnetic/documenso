// Run with: node --test docker/front-door.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { afterEach, test } from 'node:test';

import { createFrontDoor } from './front-door.mjs';

/** Stands in for the real app. Its behaviour comes from the environment and the path. */
const FAKE_APP = `
const http = require('node:http');
const { CRASH_MS, START_MS, MODE, PORT, IDLE } = process.env;
if (MODE === 'broken') process.exit(1);
let handled = 0;
setTimeout(() => {
  http.createServer((req, res) => {
    handled += 1;
    if (req.url === '/refuse') { res.writeHead(413); return res.end('too big'); }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/crash') process.exit(1);
      if (req.url === '/busy') process.send({ isIdle: false });
      const answer = () => {
        res.writeHead(201, 'Made', [['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'], ['Content-Type', 'application/json']].flat());
        res.end(JSON.stringify({ pid: process.pid, handled, method: req.method, url: req.url, host: req.headers.host, forwarded: req.headers['x-forwarded-for'], body: Buffer.concat(chunks).toString() }));
      };
      setTimeout(answer, req.url === '/slow' ? 600 : 0);
    });
  }).listen(Number(PORT), '127.0.0.1');
  if (IDLE !== 'no') process.send({ isIdle: true });
  if (CRASH_MS) setTimeout(() => process.exit(1), Number(CRASH_MS));
}, Number(START_MS || 0));
`;

const freePort = async () => {
  const server = net.createServer().listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address();

  server.close();
  await once(server, 'close');

  return port;
};

const wait = async (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (check, label) => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) {
      return;
    }

    await wait(25);
  }

  assert.fail(`Timed out waiting until ${label}`);
};

let open = null;

const openDoor = async ({ env = () => ({}), ...options } = {}) => {
  const appPort = await freePort();
  const logs = [];
  const launched = [];
  let gaveUp = 0;

  const door = createFrontDoor({
    appPort,
    launch: () => {
      const child = spawn(process.execPath, ['-e', FAKE_APP], {
        env: { ...process.env, PORT: String(appPort), ...env(launched.length + 1) },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });

      launched.push(child);

      return child;
    },
    onGiveUp: () => {
      gaveUp += 1;
    },
    log: (line) => logs.push(line),
    idleAfterMs: 200,
    idleAfterAiMs: 200,
    tickMs: 25,
    retryDelayMs: 50,
    ...options,
  });

  door.server.listen(0, '127.0.0.1');
  await once(door.server, 'listening');

  open = door;

  const { port } = door.server.address();

  return { door, logs, launched, url: `http://127.0.0.1:${port}`, port, gaveUp: () => gaveUp };
};

afterEach(async () => {
  await open?.close();
  open = null;
});

test('requests that arrive while the app starts are held, then answered', async () => {
  const { url, launched } = await openDoor({ env: () => ({ START_MS: '500' }) });

  const answers = await Promise.all([1, 2, 3, 4, 5].map(async () => fetch(url)));

  assert.deepEqual(
    answers.map((answer) => answer.status),
    [201, 201, 201, 201, 201],
  );
  assert.equal(launched.length, 1);
});

test('the app sleeps when idle, and the next request wakes it', async () => {
  const { url, door, launched } = await openDoor();

  const first = await (await fetch(url)).json();

  await until(() => door.getState() === 'asleep', 'asleep');
  assert.ok(launched[0].signalCode, 'the app really stopped');

  const answer = await fetch(url, { method: 'POST', body: 'hello' });
  const second = await answer.json();

  assert.equal(answer.status, 201);
  assert.equal(second.body, 'hello');
  assert.notEqual(second.pid, first.pid);
  assert.equal(launched.length, 2);
});

test('a request that arrives while the app is going to sleep is answered', async () => {
  const { url, door } = await openDoor();

  await fetch(url);
  await until(() => door.getState() !== 'awake', 'going to sleep');

  assert.equal((await fetch(url)).status, 201);
});

test('the app does not sleep while it has work', async () => {
  const { url, door } = await openDoor();

  await fetch(`${url}/busy`);
  await wait(700);

  assert.equal(door.getState(), 'awake');
});

test('the app does not sleep during a request', async () => {
  const { url, launched } = await openDoor({ idleAfterMs: 50, idleAfterAiMs: 50 });

  assert.equal((await fetch(`${url}/slow`)).status, 201);
  assert.equal(launched.length, 1);
});

test('the app stays awake longer after AI use', async () => {
  const { url, door } = await openDoor({ idleAfterMs: 50, idleAfterAiMs: 900 });

  await fetch(`${url}/mcp`, { method: 'POST' });
  await wait(500);
  assert.equal(door.getState(), 'awake');

  await until(() => door.getState() === 'asleep', 'asleep');
});

test('nothing about a request or an answer is changed', async () => {
  const { port } = await openDoor();

  const request = http.request({
    port,
    host: '127.0.0.1',
    method: 'PUT',
    path: '/a%20b?c=d&c=e',
    headers: { Host: 'sign.example.test', 'X-Forwarded-For': '203.0.113.7', 'Content-Type': 'text/plain' },
  });

  const body = 'x'.repeat(3_000_000);

  request.end(body);

  const [answer] = await once(request, 'response');
  const seen = JSON.parse(Buffer.concat(await answer.toArray()).toString());

  assert.equal(answer.statusCode, 201);
  assert.equal(answer.statusMessage, 'Made');
  assert.deepEqual(answer.headers['set-cookie'], ['a=1', 'b=2']);
  assert.equal(seen.method, 'PUT');
  assert.equal(seen.url, '/a%20b?c=d&c=e');
  assert.equal(seen.host, 'sign.example.test');
  assert.equal(seen.forwarded, '203.0.113.7');
  assert.equal(seen.body.length, body.length);
});

test('an app that crashes is started again, without repeating the request', async () => {
  const { url, launched } = await openDoor({ env: () => ({ IDLE: 'no' }) });

  assert.equal((await fetch(`${url}/crash`, { method: 'POST' })).status, 502);

  // Background jobs need it back even if nobody asks.
  await until(() => launched.length === 2, 'started again');

  const next = await fetch(url);

  assert.equal(next.status, 201);
  assert.equal((await next.json()).handled, 1);
  assert.equal(launched.length, 2);
});

test('a failed wake is retried, and sleeping is then turned off', async () => {
  const { url, door, logs, launched } = await openDoor({
    env: (attempt) => (attempt === 2 ? { MODE: 'broken' } : {}),
  });

  await fetch(url);
  await until(() => door.getState() === 'asleep', 'asleep');

  assert.equal((await fetch(url)).status, 201);
  assert.equal(launched.length, 3);
  assert.ok(logs.some((line) => line.includes('Sleeping is off for now')));

  await wait(700);
  assert.equal(door.getState(), 'awake');
});

test('a slow wake turns sleeping off, a slow first start does not', async () => {
  const { url, door, logs } = await openDoor({ slowWakeMs: 100, env: () => ({ START_MS: '300' }) });

  await fetch(url);
  await until(() => door.getState() === 'asleep', 'asleep');
  assert.ok(!logs.some((line) => line.includes('Sleeping is off')));

  await fetch(url);
  await wait(700);
  assert.equal(door.getState(), 'awake');
});

test('a start that hangs is stopped and tried again', async () => {
  const { url, launched } = await openDoor({
    startTimeoutMs: 1500,
    env: (attempt) => (attempt === 1 ? { START_MS: '60000' } : {}),
  });

  assert.equal((await fetch(url)).status, 201);
  assert.ok(launched[0].signalCode);
});

test('an app that never starts is given up on, with a clear answer', async () => {
  const { url, gaveUp, launched } = await openDoor({ env: () => ({ MODE: 'broken' }) });

  const answer = await fetch(url);

  assert.equal(answer.status, 503);
  assert.equal(answer.headers.get('retry-after'), '10');
  assert.match((await answer.json()).error_description, /try again/);
  assert.equal(launched.length, 3);
  await until(() => gaveUp() === 1, 'given up');
});

test('an app that keeps crashing is given up on', async () => {
  const { url, gaveUp, launched } = await openDoor({ env: () => ({ CRASH_MS: '100', IDLE: 'no' }) });

  await fetch(url);
  await until(() => gaveUp() === 1, 'given up');
  await wait(500);

  assert.equal(launched.length, 3);
  assert.equal(gaveUp(), 1);
  assert.equal((await fetch(url)).status, 503);
});

test('crashes long apart are not added up', async () => {
  const { url, gaveUp, launched } = await openDoor({
    crashWindowMs: 50,
    env: (attempt) => (attempt <= 4 ? { CRASH_MS: '150', IDLE: 'no' } : { IDLE: 'no' }),
  });

  await fetch(url);
  await until(() => launched.length === 5, 'started a fifth time');
  assert.equal((await fetch(url)).status, 201);
  assert.equal(gaveUp(), 0);
});

test('a refused upload gets the refusal, not an error', async () => {
  const { port } = await openDoor({ env: () => ({ IDLE: 'no' }) });
  const body = Buffer.alloc(20_000_000);

  for (let i = 0; i < 10; i += 1) {
    const request = http.request({ port, host: '127.0.0.1', method: 'PUT', path: '/refuse' });

    request.end(body);

    const [answer] = await once(request, 'response');

    assert.equal(answer.statusCode, 413);
    assert.equal(Buffer.concat(await answer.toArray()).toString(), 'too big');
  }
});

test('someone who leaves while waiting is forgotten', async () => {
  const { url, port, door } = await openDoor({ env: () => ({ START_MS: '400' }) });
  const request = http.request({ port, host: '127.0.0.1', method: 'POST', path: '/left' });

  request.on('error', () => {});
  request.write('half of it');
  await wait(100);
  request.destroy();

  const next = await fetch(url);

  // The app never saw the abandoned one, and it does not keep the app awake.
  assert.equal((await next.json()).handled, 1);
  await until(() => door.getState() === 'asleep', 'asleep');
});

test('closing during a start tells waiting requests to try again', async () => {
  const { url, door } = await openDoor({ env: () => ({ START_MS: '60000' }) });
  const waiting = fetch(url);

  await wait(200);
  await Promise.all([door.close(), waiting]);
  assert.equal((await waiting).status, 503);
});

test('a request is not held forever', async () => {
  const { url } = await openDoor({ holdMs: 200, env: () => ({ START_MS: '1500', IDLE: 'no' }) });

  const answer = await fetch(url, { headers: { Accept: 'text/html' } });

  assert.equal(answer.status, 503);
  assert.match(await answer.text(), /http-equiv="refresh"/);

  await wait(1700);
  assert.equal((await fetch(url)).status, 201);
});

test('a sleeping app is started now and then to check that it can', async () => {
  const { url, launched, logs } = await openDoor({ checkEveryMs: 200 });

  await fetch(url);
  await until(() => launched.length >= 2, 'the check ran');
  assert.ok(logs.some((line) => line.includes('check that it still can')));
});

test('closing stops the app', async () => {
  const { url, door, launched } = await openDoor();

  await fetch(url);
  await door.close();

  assert.ok(launched[0].signalCode);
});
