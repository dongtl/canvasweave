import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Agent, request as httpRequest} from 'undici';
import {createApp} from '../src/app.js';

async function fixture(t: test.TestContext, mode: 'headers'|'body'|'hanging'|'unread-error', timeoutMs: number, responseDelay = 100) {
  let executions = 0;
  let executionClosed = false;
  const executionSockets = new Set<import('node:net').Socket>();
  let received!: () => void;
  const started = new Promise<void>(resolve => { received = resolve; });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/ready') { res.end(JSON.stringify({acceptingExecution: true})); return; }
    assert.equal(req.url, '/v1/execute');
    executions++;
    executionSockets.add(req.socket);
    req.socket.on('close', () => executionSockets.delete(req.socket));
    received();
    res.on('close', () => { executionClosed = true; });
    if (mode === 'unread-error') { res.writeHead(429); res.write('{"detail":"busy'); return; }
    if (mode === 'body') { res.writeHead(200); res.write('{"status":'); }
    if (mode !== 'hanging') {
      const timer = setTimeout(() => res.end(mode === 'body' ? '"succeeded"}' : '{"status":"succeeded"}'), responseDelay);
      res.on('close', () => clearTimeout(timer));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  const dir = await mkdtemp(join(tmpdir(), 'agent-http-'));
  const app = await createApp({databasePath: join(dir, 'db.sqlite'), storagePath: join(dir, 'files'), workerEnabled: false,
    internalToken: 'test-only', agentUrl: `http://127.0.0.1:${address.port}`, agentTimeoutMs: timeoutMs, shutdownTimeoutMs: 15});
  t.after(async () => {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  const task = (await app.inject({method: 'POST', url: '/api/tasks', payload: {requirement: 'offline timeout boundary'}})).json();
  const run = (await app.inject({method: 'POST', url: `/api/tasks/${task.id}/runs`, payload: {operation: 'execute'}})).json();
  return {app, run, started, executions: () => executions, executionClosed: () => executionClosed,
    openConnections: () => executionSockets.size};
}

// Scale native fetch's independent five-minute parser budget down to 30 ms.
// The real server still delays its headers/body; no execution response is mocked.
function shortDefaultFetch(t: test.TestContext) {
  const dispatcher = new Agent();
  t.after(() => dispatcher.destroy());
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit = {}) => {
    const response = await httpRequest(url, {dispatcher, method: (init.method ?? 'GET') as 'GET'|'POST',
      headers: Object.fromEntries(new Headers(init.headers)), body: init.body as string | undefined,
      signal: init.signal, headersTimeout: 30, bodyTimeout: 30});
    return new Response(await response.body.text(), {status: response.statusCode, headers: {'content-type': 'application/json'}});
  });
}

for (const mode of ['headers', 'body'] as const) test(`execute ${mode} wait uses the configured request budget beyond fetch defaults`, async t => {
  shortDefaultFetch(t);
  const dispatched: {headersTimeout?: number|null; bodyTimeout?: number|null; idempotent?: boolean}[] = [];
  const original = Agent.prototype.dispatch;
  t.mock.method(Agent.prototype, 'dispatch', function(this: Agent, options, handler) {
    if (options.path === '/v1/execute') dispatched.push(options);
    return original.call(this, options, handler);
  });
  const {app, run, executions} = await fixture(t, mode, 4000, 1500);
  assert.equal(await app.processNextRun(), true);
  assert.equal((await app.store.getRun(run.id))?.status, 'succeeded');
  assert.equal(executions(), 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].headersTimeout, 4000);
  assert.equal(dispatched[0].bodyTimeout, 4000);
  assert.equal(dispatched[0].idempotent, false);
});

for (const mode of ['headers', 'body'] as const) test(`configured deadline interrupts delayed ${mode}, releases the connection, and never retries`, async t => {
  const {app, run, executions, executionClosed} = await fixture(t, mode, 40, 500);
  const start = Date.now();
  assert.equal(await app.processNextRun(), true);
  assert.equal((await app.store.getRun(run.id))?.status, 'unknown');
  assert(Date.now() - start < 450);
  for (let i = 0; i < 20 && !executionClosed(); i++) await delay(5);
  assert.equal(executionClosed(), true);
  assert.equal(await app.processNextRun(), false);
  assert.equal(executions(), 1);
});

test('worker shutdown aborts the real long request before its deadline and settles unknown', async t => {
  const {app, run, started, executions, executionClosed} = await fixture(t, 'hanging', 5000);
  const processing = app.processNextRun();
  await started;
  const start = Date.now();
  await app.stopWorker();
  await processing;
  assert(Date.now() - start < 500);
  assert.equal((await app.store.getRun(run.id))?.status, 'unknown');
  for (let i = 0; i < 20 && !executionClosed(); i++) await delay(5);
  assert.equal(executionClosed(), true);
  assert.equal(executions(), 1);
});

test('an unread error body is destroyed while the existing HTTP failure policy is preserved', async t => {
  const {app, run, executions, openConnections} = await fixture(t, 'unread-error', 5000);
  await app.processNextRun();
  assert.equal((await app.store.getRun(run.id))?.status, 'failed');
  assert.match((await app.store.getRun(run.id))?.error ?? '', /Agent 正在处理/);
  for (let i = 0; i < 20 && openConnections(); i++) await delay(5);
  assert.equal(openConnections(), 0);
  assert.equal(executions(), 1);
});

test('closing one app releases its idle execution pool without affecting another app', async t => {
  const first = await fixture(t, 'headers', 1000, 0);
  const second = await fixture(t, 'headers', 1000, 0);
  await first.app.processNextRun();
  assert.equal(first.openConnections(), 1);
  await first.app.close();
  for (let i = 0; i < 20 && first.openConnections(); i++) await delay(5);
  assert.equal(first.openConnections(), 0);
  await second.app.processNextRun();
  assert.equal((await second.app.store.getRun(second.run.id))?.status, 'succeeded');
  assert.equal(second.executions(), 1);
});
