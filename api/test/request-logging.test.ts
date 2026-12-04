import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import {mockAgentHttp} from './helpers/agent-http.js';

async function fixture(t: test.TestContext, options: Record<string, unknown> = {}) {
  const records: any[] = [];
  const logger = Object.fromEntries(['debug','info','warn','error'].map(level => [level,
    (event: string, message: string, fields = {}) => records.push({level,event,message,...fields})]));
  logger.close = async () => {};
  const dir = await mkdtemp(join(tmpdir(), 'media-request-log-'));
  const app = await createApp({ databasePath:join(dir,'db.sqlite'), storagePath:join(dir,'files'), workerEnabled:false, logger, ...options } as any);
  t.after(async () => { await app.close(); await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}); });
  return {app,records};
}

test('HTTP logs correlate validated IDs without recording query strings or request bodies', async t => {
  const {app,records} = await fixture(t);
  const response = await app.inject({method:'POST',url:'/api/tasks?token=QUERY_PRIVATE',headers:{'x-request-id':'web-request-1'},payload:{requirement:'CUSTOMER_PRIVATE'}});
  assert.equal(response.headers['x-request-id'],'web-request-1');
  const completed = records.find(r => r.event === 'http.completed');
  assert.equal(completed.requestId,'web-request-1');
  assert.equal(completed.path,'/api/tasks');
  assert.equal(completed.status,200);
  assert.equal(typeof completed.durationMs,'number');
  assert(!JSON.stringify(records).includes('QUERY_PRIVATE'));
  assert(!JSON.stringify(records).includes('CUSTOMER_PRIVATE'));
  const invalid = await app.inject({url:'/api/tasks',headers:{'x-request-id':'invalid id?token=x'}});
  assert.match(String(invalid.headers['x-request-id']),/^[a-zA-Z0-9_-]{1,64}$/);
});

test('unexpected request failure is logged and retains a safe public error', async t => {
  const {app,records} = await fixture(t);
  app.get('/test/failure',async () => { throw new Error('socket terminated unexpectedly'); });
  const response = await app.inject({url:'/test/failure',headers:{'x-request-id':'failed-request'}});
  assert.equal(response.statusCode,500);
  assert.equal(response.json().error.code,'INTERNAL_ERROR');
  assert(!response.body.includes('socket'));
  assert(records.some(r => r.event === 'http.failed' && r.requestId === 'failed-request' && r.error instanceof Error));
});

test('frontend diagnostics are bounded, allowlisted and distinguish original and report request IDs', async t => {
  const {app,records} = await fixture(t);
  const payload={event:'http.failed',message:'Network unavailable',requestId:'original-request',path:'/api/tasks?token=hidden',status:503};
  const accepted=await app.inject({method:'POST',url:'/api/diagnostics/frontend',headers:{'x-request-id':'report-request'},payload});
  assert.equal(accepted.statusCode,202);
  const entry=records.find(r => r.service === 'frontend');
  assert.equal(entry.requestId,'original-request');assert.equal(entry.reportRequestId,'report-request');
  assert.equal(entry.path,'/api/tasks');
  const invalid=await app.inject({method:'POST',url:'/api/diagnostics/frontend',payload:{...payload,event:'server.started'}});
  assert.equal(invalid.statusCode,400);
  const oversized=await app.inject({method:'POST',url:'/api/diagnostics/frontend',payload:{...payload,message:'x'.repeat(501)}});
  assert.equal(oversized.statusCode,400);
  for(let n=0;n<25;n++) await app.inject({method:'POST',url:'/api/diagnostics/frontend',payload});
  assert(records.filter(r => r.service === 'frontend').length <= 20);
});

test('queued run logs link the browser request to Agent execution and outcome', async t => {
  let forwarded: unknown;
  const server=createServer((req,res) => { forwarded=req.headers['x-request-id'];res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'succeeded'})); });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const address=server.address();assert(address && typeof address !== 'string');
  const {app,records}=await fixture(t,{agentUrl:`http://127.0.0.1:${address.port}`,internalToken:'TEST_TOKEN'});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'private input'}})).json();
  const response=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,headers:{'x-request-id':'browser-run-request'},payload:{operation:'generate'}});
  const run=response.json();
  await app.processNextRun();
  assert.equal(forwarded,run.id);
  assert(records.some(r=>r.event==='run.queued' && r.requestId==='browser-run-request' && r.runId===run.id));
  assert(records.some(r=>r.event==='run.completed' && r.runId===run.id && r.status==='succeeded'));
});

test('Agent validation errors retain bounded redacted detail and correlated logs', async t => {
  let message: string | undefined = 'Node llm-1: missing input prompt; api_key=PRIVATE_KEY Bearer PRIVATE_BEARER https://example.invalid/a?token=PRIVATE_QUERY TEST_TOKEN ' + 'x'.repeat(600);
  mockAgentHttp(t,async (url: URL) => Response.json(url.pathname==='/ready' ? {acceptingExecution:true} : {status:'failed',message}));
  const {app,records}=await fixture(t,{agentUrl:'https://agent.invalid',internalToken:'TEST_TOKEN'});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'PRIVATE_CUSTOMER_INPUT'}})).json();
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  await app.processNextRun();
  const finished=await app.store.getRun(run.id);
  assert.equal(finished?.status,'failed');
  assert.match(finished?.error??'',/Node llm-1: missing input prompt/);
  assert.equal(finished?.error?.length,500);
  assert(records.some(r=>r.event==='agent.execution_failed' && r.requestId===run.id && r.runId===run.id && r.taskId===task.id && r.error===finished?.error));
  const saved=JSON.stringify({finished,records});
  for(const secret of ['PRIVATE_KEY','PRIVATE_BEARER','PRIVATE_QUERY','TEST_TOKEN','PRIVATE_CUSTOMER_INPUT']) assert(!saved.includes(secret));
  message=undefined;
  const fallback=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  await app.processNextRun();
  assert.equal((await app.store.getRun(fallback.id))?.error,'处理未完成，已保存的资料和结果仍然保留。');
});
