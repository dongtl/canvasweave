import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {createApp} from '../src/app.js';
import type {Asset} from '../src/contracts.js';

const headers = {'x-internal-token': 'review-test'};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const sourceHash = createHash('sha256').update(png).digest('hex');
const otherHash = createHash('sha256').update('different file bytes').digest('hex');

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-refs-'));
  const app = await createApp({databasePath: join(dir, 'db'), storagePath: join(dir, 'files'), internalToken: 'review-test', workerEnabled: false});
  t.after(async () => {
    await app.close();
    assert(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  const task = (await app.inject({method: 'POST', url: '/api/tasks', payload: {requirement: 'Review local fixture'}})).json();
  const boundary = 'review-upload';
  const upload = await app.inject({method: 'POST', url: `/api/tasks/${task.id}/uploads`,
    headers: {'content-type': `multipart/form-data; boundary=${boundary}`},
    payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="source.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from(`\r\n--${boundary}--\r\n`)])});
  assert.equal(upload.statusCode, 200, upload.body);
  const source: Asset = upload.json().assets[0];
  const extracted: Asset = {...source, id: 'extracted-image', nodeId: undefined, kind: 'extracted', sourceId: source.id, createdAt: '2026-09-18T10:11:33.914Z'};
  await app.store.insertAsset(extracted);
  const generated: Asset = {...source, id: 'generated-image', kind: 'generated', version: 2};
  await app.store.insertAsset(generated);
  const save = (refs: object[], prefix = 'internal') => app.inject({method: 'POST', url: `/${prefix}/tasks/${task.id}/workspace/entries`, headers,
    payload: {kind: 'review', title: 'Image review', content: 'Compared source and output.', refs}});
  return {app, task, source, extracted, generated, save};
}

test('workspace reviews preserve timestamp observations for uploaded/extracted images and numeric result versions', async t => {
  const {app, task, source, extracted, generated, save} = await fixture(t);
  assert.equal(source.version, undefined);
  assert.equal((source.metadata.storage as {sha256: string}).sha256, sourceHash);
  const refs = [source, extracted, generated].map(asset => ({assetId: asset.id, version: asset.version ?? asset.createdAt, sourceHash}));
  for (const prefix of ['internal', 'api']) {
    const result = await save(refs, prefix);
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json().refs, refs);
    const saved = (await app.store.workspace(task.id)).entries.find(entry => entry.id === result.json().id);
    assert.deepEqual(saved?.refs, refs);
  }
});

test('workspace review rejects stale or forged versions/hashes atomically', async t => {
  const {app, task, source, extracted, generated, save} = await fixture(t);
  const valid = {assetId: generated.id, version: 2, sourceHash};
  const badRefs: object[] = [
    {assetId: source.id, version: '2026-09-18T00:00:00.000Z', sourceHash},
    {assetId: source.id, version: 1, sourceHash},
    {assetId: extracted.id, version: extracted.createdAt},
    {assetId: source.id, version: source.createdAt, sourceHash: otherHash},
    {assetId: generated.id, version: generated.createdAt, sourceHash},
    {assetId: generated.id, version: '2', sourceHash},
    {assetId: generated.id, version: 1, sourceHash},
    {assetId: generated.id, version: 2, sourceHash: otherHash},
    {assetId: generated.id, version: 2, sourceHash: null},
    {assetId: generated.id, version: 2, sourceHash, sha256: otherHash},
    {assetId: generated.id, version: 2, sha256: otherHash},
    {assetId: generated.id, version: 2, sourceHash, mimeType: 'image/jpeg'},
    {assetId: generated.id, version: 2, sourceHash, taskId: 'foreign-task'},
    {assetId: 'missing', version: 2, sourceHash},
    {comparison: [{assetId: generated.id, version: 2, sourceHash: otherHash}]},
  ];
  const before = await app.store.workspace(task.id);
  for (const invalid of badRefs) {
    const result = await save([valid, invalid]);
    assert.equal(result.statusCode, 400, JSON.stringify(invalid) + ': ' + result.body);
    assert.equal(result.json().error.code, 'INVALID_ASSET');
    assert.deepEqual(await app.store.workspace(task.id), before, 'A rejected review must add neither entry nor event');
  }
});

test('workspace references remain task-scoped even when foreign assets have matching observations', async t => {
  const {app, source, save} = await fixture(t);
  const foreignTask = (await app.inject({method: 'POST', url: '/api/tasks', payload: {requirement: 'Other task'}})).json();
  const foreign: Asset = {...source, id: 'foreign-image', taskId: foreignTask.id, nodeId: undefined};
  await app.store.insertAsset(foreign);
  const response = await save([{assetId: foreign.id, version: foreign.createdAt, sourceHash}]);
  assert.equal(response.statusCode, 400, response.body);
});

test('legacy image hashes are a fallback, never an override for stored bytes', async t => {
  const {app, extracted, save} = await fixture(t);
  const legacy: Asset = {...extracted, id: 'legacy-image', metadata: {imageSha256: sourceHash}};
  const conflict: Asset = {...extracted, id: 'conflicting-image', metadata: {...extracted.metadata, imageSha256: otherHash}};
  const unhashed: Asset = {...extracted, id: 'unhashed-image', metadata: {}};
  for (const asset of [legacy, conflict, unhashed]) await app.store.insertAsset(asset);
  for (const asset of [legacy, conflict]) {
    const result = await save([{assetId: asset.id, version: asset.createdAt, sourceHash}]);
    assert.equal(result.statusCode, 200, result.body);
  }
  for (const asset of [conflict, unhashed]) {
    const result = await save([{assetId: asset.id, version: asset.createdAt, sourceHash: otherHash}]);
    assert.equal(result.statusCode, 400, result.body);
  }
});

test('a document image cannot use its parent document as an independently reviewed image', async t => {
  const {app, source, save} = await fixture(t);
  const document: Asset = {...source, id: 'document-parent', nodeId: undefined, filename: 'brief.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    metadata: {storage: {...source.metadata.storage as object, sha256: otherHash}}};
  await app.store.insertAsset(document);
  const result = await save([{assetId: document.id, version: document.createdAt, sourceHash, documentImage: true, imageIndex: 0}]);
  assert.equal(result.statusCode, 400, result.body);
  assert.match(result.json().error.message, /extract/i);
});

test('legacy workspace refs still work but node inputs keep numeric AssetRef versions', async t => {
  const {app, task, source, generated, save} = await fixture(t);
  assert.equal((await save([{assetId: source.id}, {assetId: generated.id, version: 2}])).statusCode, 200);
  const before = await app.store.getTask(task.id);
  const reference = {assetId: source.id, version: source.createdAt, sourceHash};
  const rejected = await app.inject({method: 'PATCH', url: `/api/tasks/${task.id}/graph`, payload: {expectedRevision: before!.revision,
    operations: [{type: 'add_node', node: {id: 'consumer', type: 'image.generate', position: {x: 700, y: 0},
      data: {label: 'Consumer', inputsValues: {references: {type: 'constant', content: [reference]}}}}}]}});
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.deepEqual(await app.store.getTask(task.id), before);
  const accepted = await app.inject({method: 'PATCH', url: `/api/tasks/${task.id}/graph`, payload: {expectedRevision: before!.revision,
    operations: [{type: 'add_node', node: {id: 'consumer', type: 'image.generate', position: {x: 700, y: 0},
      data: {label: 'Consumer', inputsValues: {references: {type: 'constant', content: [{assetId: generated.id, version: 2}]}}}}}]}});
  assert.equal(accepted.statusCode, 200, accepted.body);
});
