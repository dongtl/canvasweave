import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/app.js';
import type { Run } from '../src/contracts.js';

const headers={'x-internal-token':'test-token'};
async function fixture(t:test.TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'media-delete-'));
  const config={databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false,internalToken:'test-token'};
  const app=await createApp(config);
  t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'保留资料但从工作区删除'}})).json();
  return {app,config,task};
}
async function upload(app:Awaited<ReturnType<typeof createApp>>,id:string) {
  const boundary='task-delete-upload';
  return app.inject({method:'POST',url:`/api/tasks/${id}/uploads`,headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 saved\r\n--${boundary}--\r\n`)});
}

test('deletion hides ordinary access while retaining assets, snapshots, history and reusable resources after reopen',async t=>{
  const {app,config,task}=await fixture(t);
  const uploaded=await upload(app,task.id);assert.equal(uploaded.statusCode,200,uploaded.body);
  const asset=uploaded.json().assets[0];
  assert.deepEqual(await app.store.listRuns(task.id),[]);
  const chat=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'保存过的对话'}})).json().run;
  await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${chat.id}/events`,headers,payload:{id:'saved-event',type:'status',text:'保存记录'}});
  await app.store.claimRun(chat.id);await app.store.finishRun(chat.id,'succeeded');
  const current=(await app.store.getTask(task.id))!;
  const resource=(await app.inject({method:'POST',url:'/api/resources/workflows',payload:{name:'保留模板',graph:current.graph}})).json();
  const files=await readdir(config.storagePath);
  const deleted=await app.inject({method:'DELETE',url:`/api/tasks/${task.id}`});
  assert.equal(deleted.statusCode,200,deleted.body);assert.deepEqual(deleted.json(),{deleted:true,id:task.id});
  assert.deepEqual((await app.inject({method:'GET',url:'/api/tasks'})).json().tasks,[]);
  for(const url of [`/api/tasks/${task.id}`,`/internal/tasks/${task.id}`,`/api/tasks/${task.id}/history`,`/api/tasks/${task.id}/history/0`,`/api/tasks/${task.id}/conversation-events`,`/api/tasks/${task.id}/events`,`/api/assets/${asset.id}/file`,`/api/runs/${chat.id}/events`]) {
    assert.equal((await app.inject({method:'GET',url,headers})).statusCode,404,url);
  }
  for(const request of [
    {method:'PATCH' as const,url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:current.revision,operations:[]}},
    {method:'POST' as const,url:`/api/tasks/${task.id}/chat`,payload:{message:'不应恢复'}},
    {method:'POST' as const,url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}},
    {method:'POST' as const,url:`/internal/tasks/${task.id}/actions`,payload:{expectedRevision:current.revision,operations:[]}},
    {method:'POST' as const,url:`/internal/tasks/${task.id}/runs`,payload:{scope:'all',requestId:'late',parentRunId:chat.id,expectedRevision:current.revision}},
    {method:'POST' as const,url:`/internal/tasks/${task.id}/runs/${chat.id}/events`,payload:{id:'late-event',type:'status',text:'不应恢复'}},
    {method:'POST' as const,url:`/api/runs/${chat.id}/cancel`,payload:{}}
  ])assert.equal((await app.inject({...request,headers})).statusCode,404,request.url);
  assert.equal((await upload(app,task.id)).statusCode,404);
  assert.deepEqual(await readdir(config.storagePath),files);
  assert((await app.store.listResources()).some(item=>item.id===resource.id));
  const db=new DatabaseSync(config.databasePath);
  try {
    assert(db.prepare('SELECT deleted_at FROM media_workflow_tasks WHERE id=?').get(task.id)?.deleted_at);
    for(const table of ['assets','runs','task_revisions','conversation_events'])assert(Number(db.prepare(`SELECT COUNT(*) AS n FROM media_workflow_${table} WHERE task_id=?`).get(task.id)?.n)>0,table);
  }finally{db.close();}
  await app.close();const reopened=await createApp(config);
  try {assert.equal(await reopened.store.getTask(task.id),undefined);assert.equal(await reopened.store.getRun(chat.id),undefined);assert.deepEqual(await reopened.store.listTasks(),[]);}finally{await reopened.close();}
});

test('queued and running tasks cannot be deleted until the original run has stopped',async t=>{
  const {app,task}=await fixture(t);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  const deletion=()=>app.inject({method:'DELETE',url:`/api/tasks/${task.id}`});
  for(const status of ['queued','running']) {
    if(status==='running')await app.store.claimRun(run.id);
    const response=await deletion();assert.equal(response.statusCode,409,response.body);assert.equal(response.json().error.code,'TASK_HAS_ACTIVE_RUNS');
    assert(await app.store.getTask(task.id));
  }
  await app.store.requestCancel(run.id);
  assert.equal((await deletion()).statusCode,409,'a cancellation request does not mean the running task stopped');
  await app.store.finishRun(run.id,'interrupted');assert.equal((await deletion()).statusCode,200);
});

test('unknown runs retain the task for late results while confirmed failed runs allow deletion',async t=>{
  const {app,task}=await fixture(t);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  await app.store.claimRun(run.id);await app.store.finishRun(run.id,'unknown','Connection lost; result may still arrive');
  const denied=await app.inject({method:'DELETE',url:`/api/tasks/${task.id}`});
  assert.equal(denied.statusCode,409,denied.body);assert.equal(denied.json().error.code,'TASK_HAS_UNRESOLVED_RUNS');
  assert.equal(denied.json().error.message,'任务有结果尚未确认的运行，请先核实运行状态后再删除');
  assert.equal((await app.store.getRun(run.id))!.status,'unknown');assert(await app.store.getTask(task.id));
  const other=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'已确认失败'}})).json();
  const failed=(await app.inject({method:'POST',url:`/api/tasks/${other.id}/runs`,payload:{operation:'execute'}})).json();
  await app.store.claimRun(failed.id);await app.store.finishRun(failed.id,'failed','Confirmed failure');
  assert.equal((await app.inject({method:'DELETE',url:`/api/tasks/${other.id}`})).statusCode,200);
});

for(const deleteFirst of [true,false])test(`deletion and new admission are exclusive (delete first: ${deleteFirst})`,async t=>{
  const {app,task}=await fixture(t);
  const run:Run={id:'racing-run',taskId:task.id,operation:'execute',status:'queued',inputRevision:0,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  const attempts=deleteFirst?[app.store.deleteTask(task.id),app.store.createRun(run)]:[app.store.createRun(run),app.store.deleteTask(task.id)];
  const results=await Promise.allSettled(attempts);
  const [deletion,admission]=deleteFirst?results:[results[1],results[0]];
  assert.notEqual(deletion.status,admission.status);
  if(deletion.status==='fulfilled') {assert.equal(await app.store.getTask(task.id),undefined);assert.equal(await app.store.getRun(run.id),undefined);}
  else {assert(await app.store.getTask(task.id));assert.equal((await app.store.getRun(run.id))!.status,'queued');}
});

test('deleting a task broadcasts task.deleted and ends its existing SSE without a server',async t=>{
  const {app,task}=await fixture(t);
  let initialized!:()=>void;const ready=new Promise<void>(resolve=>{initialized=resolve;});
  const original=app.store.projectSnapshot.bind(app.store);
  t.mock.method(app.store,'projectSnapshot',async(id:string)=>{const snapshot=await original(id);initialized();return snapshot;});
  const stream=app.inject({method:'GET',url:`/api/tasks/${task.id}/events`});
  await ready;
  assert.equal((await app.inject({method:'DELETE',url:`/api/tasks/${task.id}`})).statusCode,200);
  const response=await stream;
  assert.match(response.body,/event: task.deleted/);assert(response.body.includes(JSON.stringify({id:task.id})));
});
