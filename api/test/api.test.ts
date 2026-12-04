import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';

async function fixture(t: test.TestContext, options: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'media-api-'));
  const config = { databasePath: join(dir, 'db.sqlite'), storagePath: join(dir, 'files'), workerEnabled: false, ...options };
  const app = await createApp(config);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { app, config, dir };
}
async function newTask(app: Awaited<ReturnType<typeof createApp>>) {
  const res = await app.inject({ method: 'POST', url: '/api/tasks', payload: { requirement: 'Create a campaign' } });
  assert.equal(res.statusCode, 200);
  return res.json();
}
const node = (id: string, type: string = 'plan') => ({ id, type, position: { x: 0, y: 0 }, data: { label: id } });

test('optional legacy output hints do not impose a fixed image count on a v2 task', async t => {
  const {app}=await fixture(t);
  const valid=await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'九宫格',outputMode:'grid'}});
  assert.equal(valid.statusCode,200);assert.equal(valid.json().count,undefined);assert.equal(valid.json().graph.schemaVersion,2);
  const flexible=await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'自定义拼图',outputMode:'grid',count:7}});
  assert.equal(flexible.statusCode,200);assert.equal(flexible.json().count,7);
  const invalid=await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'图片',count:0}});
  assert.equal(invalid.statusCode,400);
});

test('graph rejects unknown material references atomically', async t => {
  const { app } = await fixture(t);
  const task = await newTask(app);
  const invalid = {...node('image','image'),data:{label:'image',sourceIds:['missing']}};
  const response = await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node:invalid}]}});
  assert.equal(response.statusCode,400);
  assert.equal((await app.store.getTask(task.id))?.revision,0);
});

test('asset insertion requires live node and unique version per kind', async t => {
  const { app } = await fixture(t);
  const task = await newTask(app);
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node:node('image','image')}]}});
  const asset = {id:'first',taskId:task.id,kind:'layout' as const,filename:'a.png',mimeType:'image/png',nodeId:'image',url:'/api/assets/first/file',metadata:{},createdAt:new Date().toISOString()};
  await assert.rejects(app.store.insertAsset(asset),/version/i);
  await app.store.insertAsset({...asset,version:1});
  await assert.rejects(app.store.insertAsset({...asset,id:'duplicate',version:1}),/version/i);
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:1,operations:[{type:'remove_node',id:'image'}]}});
  await assert.rejects(app.store.insertAsset({...asset,id:'orphan',version:2}),/node/i);
  assert.equal((await app.store.listAssets(task.id)).length,1);
});

test('worker bounds concurrency and never publishes raw agent errors', async t => {
  const {createServer}=await import('node:http');
  let release!:()=>void;
  const gate=new Promise<void>(r=>{release=r;});
  let entered!:()=>void;
  const requested=new Promise<void>(r=>{entered=r;});
  let calls=0;
  const server=createServer(async(req,res)=>{if(req.url==='/ready'){res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',acceptingExecution:true}));return;}calls++;entered();await gate;res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'failed',message:'api_key=SECRET_PROVIDER_KEY'}));});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{release();server.close();});
  const address=server.address();assert(address&&typeof address!=='string');
  const {app}=await fixture(t,{agentUrl:`http://127.0.0.1:${address.port}`,internalToken:'test'});
  const task=await newTask(app);
  for(let n=0;n<2;n++)await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'generate'}});
  const first=app.processNextRun();await requested;
  const second=app.processNextRun();release();
  assert.equal(await second,false);await first;
  assert.equal(calls,1);
  const detail=await app.inject({method:'GET',url:`/api/tasks/${task.id}`});
  assert(!detail.body.includes('SECRET_PROVIDER_KEY'));
  assert.equal(detail.json().runs.filter((r:any)=>r.status==='queued').length,1);
});

test('task and uploaded file survive reopening the database', async t => {
  const { app, config } = await fixture(t);
  const task = await newTask(app);
  const boundary = 'testboundary';
  const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 brief\r\n--${boundary}--\r\n`);
  const upload = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/uploads`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  assert.equal(upload.statusCode, 200, upload.body);
  const asset = upload.json().assets[0];
  assert.equal(asset.kind, 'source');
  await app.close();
  const reopened = await createApp(config);
  const detail = await reopened.inject({ method: 'GET', url: `/api/tasks/${task.id}` });
  assert.equal(detail.json().assets[0].id, asset.id);
  assert.equal(detail.json().task.graph.nodes[0].type, 'input');
  const file = await reopened.inject({ method: 'GET', url: `/api/assets/${asset.id}/file` });
  assert.equal(file.statusCode, 200);
  assert.equal(file.body, '%PDF-1.7 brief');
  await reopened.close();
});

test('revision conflict and invalid batch leave graph unchanged', async t => {
  const { app } = await fixture(t);
  const task = await newTask(app);
  const url = `/api/tasks/${task.id}/graph`;
  const first = await app.inject({ method: 'PATCH', url, payload: { expectedRevision: 0, operations: [{ type: 'add_node', node: node('a') }] } });
  assert.equal(first.statusCode, 200);
  const conflict = await app.inject({ method: 'PATCH', url, payload: { expectedRevision: 0, operations: [{ type: 'add_node', node: node('b') }] } });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'REVISION_CONFLICT');
  const invalid = await app.inject({ method: 'PATCH', url, payload: { expectedRevision: 1, operations: [{ type: 'add_node', node: node('b') }, { type: 'set_edges', edges: [{ sourceNodeID: 'b', targetNodeID: 'missing' }] }] } });
  assert.equal(invalid.statusCode, 400);
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.deepEqual(detail.task.graph.nodes.map((n: {id:string}) => n.id), ['a']);
  assert.equal(detail.task.revision, 1);
});

test('editing a node preserves generated asset and historic message reference', async t => {
  const { app } = await fixture(t, { internalToken: 'test-token' });
  const task = await newTask(app);
  await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}/graph`, payload: { expectedRevision: 0, operations: [{ type: 'add_node', node: node('image-1', 'image') }] } });
  const boundary = 'assetboundary';
  const metadata = JSON.stringify({ taskId: task.id, kind: 'generated', filename: 'generated.png', mimeType: 'image/png', nodeId: 'image-1', version: 1, metadata: {} });
  const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="generated.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--${boundary}--\r\n`);
  const assetResponse = await app.inject({ method: 'POST', url: `/internal/tasks/${task.id}/assets`, headers: { 'x-internal-token': 'test-token', 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  assert.equal(assetResponse.statusCode, 200, assetResponse.body);
  const asset = assetResponse.json();
  const action = await app.inject({ method: 'POST', url: `/internal/tasks/${task.id}/actions`, headers: { 'x-internal-token': 'test-token' }, payload: { expectedRevision: 1, message: { text: 'Result', refs: [{ assetId: asset.id, nodeId: 'image-1', version: 1 }] } } });
  assert.equal(action.statusCode, 200);
  const edit = await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}/graph`, payload: { expectedRevision: 2, operations: [{ type: 'update_node', id: 'image-1', data: { label: 'revised', prompt: 'new' } }] } });
  assert.equal(edit.statusCode, 200);
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.assets[0].id, asset.id);
  assert.equal(detail.task.messages[0].refs[0].assetId, asset.id);
});

test('claim is conditional and orphaned executions keep their unresolved identity on reopen', async t => {
  const { app, config } = await fixture(t);
  const task = await newTask(app);
  const runResponse = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/runs`, payload: { operation: 'generate' } });
  assert.equal(runResponse.statusCode, 200);
  const run = runResponse.json();
  assert.equal(await app.store.claimRun(run.id), true);
  assert.equal(await app.store.claimRun(run.id), false);
  await app.close();
  const reopened = await createApp(config);
  const beforeStart = (await reopened.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(beforeStart.runs[0].status, 'running');
  await reopened.startWorker();
  const detail = (await reopened.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.runs[0].status, 'unknown');
  assert.equal(await reopened.store.claimRun(run.id), false);
  await reopened.close();
});

test('path-like upload name cannot escape storage, and missing task creates nothing', async t => {
  const { app, config, dir } = await fixture(t);
  const boundary = 'traversal';
  const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="../outside.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\r\n--${boundary}--\r\n`);
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  const absent = await app.inject({ method: 'POST', url: '/api/tasks/missing/uploads', headers, payload });
  assert.equal(absent.statusCode, 404);
  const task = await newTask(app);
  const blocked = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/uploads`, headers, payload });
  assert.equal(blocked.statusCode, 400);
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.assets.length, 0);
  await assert.rejects(readFile(join(dir, 'outside.pdf')));
  await assert.rejects(readFile(join(config.storagePath as string, 'outside.pdf')));
});

test('worker calls real HTTP agent boundary and records success; unavailable agent fails clearly', async t => {
  const { createServer } = await import('node:http');
  let captured: any;
  const server = createServer(async (req, res) => {
    if (req.url === '/ready') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({status:'ok',acceptingExecution:true})); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    captured = { token: req.headers['x-internal-token'], body: JSON.parse(Buffer.concat(chunks).toString()) };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'succeeded', message: 'Completed' }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { app } = await fixture(t, { agentUrl: `http://127.0.0.1:${address.port}`, internalToken: 'secret-test', workerEnabled: false });
  const task = await newTask(app);
  const run = (await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/runs`, payload: { operation: 'generate' } })).json();
  await app.processNextRun();
  assert.equal(captured.token, 'secret-test');
  assert.equal(captured.body.run.id, run.id);
  assert.equal(captured.body.task.id, task.id);
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.runs[0].status, 'succeeded');
});

test('occupied Agent leaves run queued without calling execute', async t => {
  const {createServer}=await import('node:http');
  let executeCalls=0;
  const server=createServer((req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/ready') res.end(JSON.stringify({status:'ok',acceptingExecution:false}));
    else {executeCalls++;res.end(JSON.stringify({status:'succeeded'}));}
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const address=server.address();assert(address&&typeof address!=='string');
  const {app}=await fixture(t,{agentUrl:`http://127.0.0.1:${address.port}`,internalToken:'test-token'});
  const task=await newTask(app);
  await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'generate'}});
  await assert.rejects(app.processNextRun(),/occupied/);
  const detail=(await app.inject({method:'GET',url:`/api/tasks/${task.id}`})).json();
  assert.equal(detail.runs[0].status,'queued');
  assert.equal(executeCalls,0);
});

test('queued run sends its creation-time graph and selected chat nodes to the agent', async t => {
  const { createServer } = await import('node:http');
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/ready') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({status:'ok',acceptingExecution:true})); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'succeeded' }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { app } = await fixture(t, { agentUrl: `http://127.0.0.1:${address.port}`, internalToken: 'test-token' });
  const task = await newTask(app);
  await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}/graph`, payload: { expectedRevision: 0, operations: [{ type: 'add_node', node: node('image-1', 'image') }] } });
  const run = (await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/chat`, payload: { message: 'Revise', nodeIds: ['image-1'] } })).json().run;
  await app.inject({ method: 'PATCH', url: `/api/tasks/${task.id}/graph`, payload: { expectedRevision: 2, operations: [{ type: 'update_node', id: 'image-1', data: { label: 'new' } }] } });
  await app.processNextRun();
  assert.equal(requests[0].run.id, run.id);
  assert.equal(requests[0].task.graph.nodes[0].data.label, 'image-1');
  assert.deepEqual(requests[0].nodeIds, ['image-1']);
});

test('unconfigured agent fails queued run without retrying it', async t => {
  const { app } = await fixture(t);
  const task = await newTask(app);
  const run = (await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/runs`, payload: { operation: 'generate' } })).json();
  assert.equal(await app.processNextRun(), true);
  const result = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json().runs[0];
  assert.equal(result.id, run.id);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /not configured/i);
  assert.equal(await app.processNextRun(), false);
});

test('internal action rejects invalid reference and rolls back graph changes', async t => {
  const { app } = await fixture(t, { internalToken: 'test-token' });
  const task = await newTask(app);
  const action = await app.inject({ method: 'POST', url: `/internal/tasks/${task.id}/actions`, headers: { 'x-internal-token': 'test-token' }, payload: { expectedRevision: 0, operations: [{ type: 'add_node', node: node('a') }], message: { text: 'Result', refs: [{ assetId: 'missing', nodeId: 'a', version: 1 }] } } });
  assert.equal(action.statusCode, 400);
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.task.revision, 0);
  assert.equal(detail.task.graph.nodes.length, 0);
});

test('oversized expanded office document is rejected before storage', async t => {
  const { app } = await fixture(t);
  const task = await newTask(app);
  const zip = Buffer.alloc(99);
  zip.writeUInt32LE(0x04034b50, 0);
  zip.writeUInt32LE(0x02014b50, 30);
  zip.writeUInt32LE(1, 50);
  zip.writeUInt32LE(300 * 1024 * 1024, 54);
  zip.writeUInt16LE(1, 58);
  zip.write('x', 76);
  zip.writeUInt32LE(0x06054b50, 77);
  zip.writeUInt16LE(1, 87);
  zip.writeUInt32LE(47, 89);
  zip.writeUInt32LE(30, 93);
  const boundary = 'ziplimit';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.docx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n`);
  const payload = Buffer.concat([head, zip, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const response = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/uploads`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, 'ARCHIVE_TOO_LARGE');
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.assets.length, 0);
});

test('explicit execution after later upload captures all assets and the selected batch binding', async t => {
  const { app } = await fixture(t);
  const task = await newTask(app);
  async function upload(name: string) {
    const boundary = 'sourcebatch';
    const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 test\r\n--${boundary}--\r\n`);
    const response = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/uploads`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
    assert.equal(response.statusCode, 200);
    return response.json();
  }
  const first = await upload('first.pdf');
  const second = await upload('second.pdf');
  assert.equal(first.run,undefined);assert.equal(second.run,undefined);
  const extractor=second.task.graph.nodes.filter((node:any)=>node.type==='document.extract').at(-1);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:extractor.id}})).json();
  const snapshot = await app.store.getSnapshot(run.id);
  assert.deepEqual(snapshot?.assets.map(a => a.id).sort(), [first.assets[0].id, second.assets[0].id].sort());
  assert.deepEqual(snapshot?.nodeIds,[extractor.id]);
  const source=snapshot?.task.graph.nodes.find(node=>node.id===extractor.data.inputsValues.files.content[0]);
  assert.deepEqual(source?.data.inputsValues?.files.content,[{assetId:second.assets[0].id,mimeType:'application/pdf'}]);
});

test('malformed JSON returns the public error structure', async t => {
  const { app } = await fixture(t);
  const response = await app.inject({ method: 'POST', url: '/api/tasks', headers: { 'content-type': 'application/json' }, payload: '{' });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, 'INVALID_REQUEST');
  assert.equal(typeof response.json().error.message, 'string');
});

test('agent timeout marks run unknown and does not replay the paid call', async t => {
  const { createServer } = await import('node:http');
  let calls = 0;
  const server = createServer((req, res) => { if(req.url==='/ready'){res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',acceptingExecution:true}));return;} calls++; setTimeout(() => res.end(JSON.stringify({ status: 'succeeded' })), 150); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { app } = await fixture(t, { agentUrl: `http://127.0.0.1:${address.port}`, internalToken: 'test-token', agentTimeoutMs: 20 });
  const task = await newTask(app);
  await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/runs`, payload: { operation: 'generate' } });
  await app.processNextRun();
  const detail = (await app.inject({ method: 'GET', url: `/api/tasks/${task.id}` })).json();
  assert.equal(detail.runs[0].status, 'unknown');
  assert.equal(await app.processNextRun(), false);
  assert.equal(calls, 1);
});

test('internal extracted asset cannot cite another task source', async t => {
  const { app } = await fixture(t, { internalToken: 'test-token' });
  const first = await newTask(app);
  const second = await newTask(app);
  const boundary = 'sourcemeta';
  const upload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="other.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\r\n--${boundary}--\r\n`);
  const source = (await app.inject({ method: 'POST', url: `/api/tasks/${second.id}/uploads`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: upload })).json().assets[0];
  const metadata = JSON.stringify({ taskId: first.id, kind: 'extracted', filename: 'text.json', mimeType: 'application/json', sourceId: source.id, metadata: {} });
  const payload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="text.json"\r\nContent-Type: application/json\r\n\r\n{}\r\n--${boundary}--\r\n`);
  const response = await app.inject({ method: 'POST', url: `/internal/tasks/${first.id}/assets`, headers: { 'x-internal-token': 'test-token', 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  assert.equal(response.statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: `/api/tasks/${first.id}` })).json().assets.length, 0);
});
