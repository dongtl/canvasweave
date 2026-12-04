import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, logContext } from '../src/logging.js';

test('logger redacts credentials, omits unsafe objects and carries async context', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-logging-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logger = createLogger({ directory, console: false, secrets: ['configured-secret'] });
  const error = Object.assign(new Error('postgres://alice:pw@db/data?token=123 configured-secret'), {
    code: '57P01', client: { password: 'hidden-password' }
  });
  await logContext.run({ requestId: 'req-123' }, async () => {
    await Promise.resolve();
    logger.error('db.failure', 'Bearer abcdef', { error, password: 'hidden-password', body: 'private-body' });
  });
  await logger.close();
  const raw = await readFile(join(directory, 'api.log'), 'utf8');
  const entry = JSON.parse(raw);
  assert.equal(entry.requestId, 'req-123');
  assert.equal(entry.error.code, '57P01');
  assert.equal(entry.error.client, undefined);
  assert.equal(entry.body, undefined);
  for (const secret of ['alice:pw', 'token=123', 'configured-secret', 'hidden-password', 'private-body', 'Bearer abcdef']) assert(!raw.includes(secret));
});

test('logger rotates serially and flushes pending writes on close', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-rotation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logger = createLogger({ directory, console: false, maxBytes: 260, backupCount: 2 });
  for (let n = 0; n < 8; n++) logger.info('tick', `entry-${n}`);
  await logger.close();
  const files = (await readdir(directory)).sort();
  assert.deepEqual(files, ['api.log', 'api.log.1', 'api.log.2']);
  const entries = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))))
    .flatMap(content => content.trim().split('\n').map(line => JSON.parse(line)));
  assert(entries.some(entry => entry.message === 'entry-7'));
  assert(entries.every(entry => entry.timestamp.endsWith('Z')));
});

test('quoted credential values in driver error text are redacted in message and stack', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-quoted-secret-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logger = createLogger({ directory, console: false });
  const error = new Error('connection failed: {"password":"FAKE_JSON_PASSWORD", "api_key":"FAKE_JSON_KEY"}');
  error.stack = 'Error: password="FAKE FIRST LAST"; token=FAKE_UNQUOTED_TOKEN; cause=connection closed';
  logger.error('db.failure', "authorization='FAKE QUOTED AUTH'", { error });
  await logger.close();
  const raw = await readFile(join(directory, 'api.log'), 'utf8');
  for (const secret of ['FAKE_JSON_PASSWORD', 'FAKE_JSON_KEY', 'FAKE FIRST LAST', 'FAKE_UNQUOTED_TOKEN', 'FAKE QUOTED AUTH']) {
    assert(!raw.includes(secret), `${secret} leaked`);
  }
  assert.match(raw, /connection failed/);
  assert.match(raw, /connection closed/);
});

test('quoted credentials stay redacted when truncation cuts off the closing quote', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-quote-boundary-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logger = createLogger({ directory, console: false });
  logger.error('db.failure', 'x'.repeat(3950) + ' {"password":"FAKE_BOUNDARY_SECRET_' + 'Z'.repeat(100) + '"}');
  logger.error('db.failure', 'x'.repeat(3950) + " {'api_key':'FAKE_SINGLE_BOUNDARY_" + 'Y'.repeat(100) + "'}");
  logger.error('db.failure', 'x'.repeat(3950) + ' password="FAKE_PLAIN_BOUNDARY_' + 'Q'.repeat(100) + '"');
  await logger.close();
  const raw = await readFile(join(directory, 'api.log'), 'utf8');
  for (const secret of ['FAKE_BOUNDARY_SECRET_', 'FAKE_SINGLE_BOUNDARY_', 'FAKE_PLAIN_BOUNDARY_']) assert(!raw.includes(secret));
});

test('frontend entries use an allowlisted service override and strip relative URL queries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-frontend-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logger = createLogger({ directory, console: false });
  logger.info('frontend.failure', '/api/task?signature=signed-secret', { service: 'frontend' });
  logger.info('api.failure', 'regular', { service: 'untrusted' });
  await logger.close();
  const [first, second] = (await readFile(join(directory, 'api.log'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(first.service, 'frontend');
  assert(!JSON.stringify(first).includes('signed-secret'));
  assert.equal(second.service, 'api');
});

test('truncation does not expose a configured secret crossing the text boundary', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-long-secret-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secret = 'sensitive-boundary-value';
  const logger = createLogger({ directory, console: false, secrets: [secret] });
  logger.info('boundary', 'x'.repeat(3990) + secret);
  await logger.close();
  const raw = await readFile(join(directory, 'api.log'), 'utf8');
  assert(!raw.includes(secret));
  assert(!raw.includes('sensitive-bo'));
});

test('file write failure reports the failure and falls back to stdout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'api-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const blocked = join(directory, 'blocked');
  await writeFile(blocked, 'not-a-directory');
  let output = '';
  t.mock.method(process.stdout, 'write', ((chunk: string) => { output += chunk; return true; }) as typeof process.stdout.write);
  const logger = createLogger({ directory: blocked, console: false });
  logger.error('failure', 'fallback entry');
  await logger.close();
  assert.match(output, /logger.file.error/);
  assert.match(output, /fallback entry/);
  assert(!output.includes('not-a-directory'));
});
