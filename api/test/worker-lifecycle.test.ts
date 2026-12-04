import test from 'node:test';
import assert from 'node:assert/strict';
import { RunWorker } from '../src/worker.js';
import { silentLogger } from '../src/logging.js';

test('worker aborts one active request after grace period and converges before stop returns', async () => {
  let aborted = false;
  let markedUnknown = false;
  const worker = new RunWorker(signal => new Promise<boolean>(resolve => {
    signal.addEventListener('abort', () => { aborted = true; resolve(true); }, {once:true});
  }), silentLogger, 1000, 30000, async () => { markedUnknown = true; });
  const execution = worker.processNextRun();
  await worker.stop(1);
  assert.equal(aborted, true);
  assert.equal(markedUnknown, true);
  assert.equal(await execution, true);
  assert.equal(await worker.processNextRun(), false);
});

test('worker stop is safe while idle', async () => {
  const worker = new RunWorker(async () => true, silentLogger, 1000, 30000, async () => { throw new Error('unexpected'); });
  await worker.stop(1);
  await worker.stop(1);
  assert.equal(await worker.processNextRun(), false);
});
