import test from 'node:test';
import assert from 'node:assert/strict';
import {validateNodeRun,validateConversationEvent} from '../src/domain.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';

const failure={schemaVersion:1,code:'INVALID_INPUT',category:'input',phase:'validation',submission:'not_sent',recovery:'repair',message:'Invalid size',nodeId:'image'};
const record={id:'record',runId:'run',taskId:'task',nodeId:'image',nodeType:'image.generate',definitionVersion:1,status:'failed',inputs:{},startedAt:'2026-12-05T00:00:00.000Z'};

test('typed preflight diagnosis crosses the actual activity event boundary',()=>{
  for(const code of ['INPUT_VALIDATION_FAILED','EXECUTION_DEPENDENCY_UNAVAILABLE','EXECUTION_PRECHECK_FAILED']) {
    const event={id:'diagnosis',type:'tool.failed',toolName:'run_nodes',toolCallId:'check',problem:{code,message:'Validation failed before submission',submission:'not_sent',scope:'a'.repeat(64)}};
    assert.equal(validateConversationEvent(event).problem?.submission,'not_sent');
  }
});

test('node records accept a valid optional execution failure and retain older records',()=>{
  assert.deepEqual(validateNodeRun(record),record);
  assert.deepEqual((validateNodeRun({...record,failure}) as any).failure,failure);
});
test('malformed outcomes cannot claim a recoverable paid call or inject arbitrary failure data',()=>{
  for(const invalid of [{...failure,submission:'maybe'},{...failure,recovery:'always_retry'},{...failure,schemaVersion:2},{...failure,message:'x'.repeat(10001)},{...failure,category:'unexpected'},{...failure,secret:'must not persist'}])
    assert.throws(()=>validateNodeRun({...record,failure:invalid}));
});

test('authenticated completion persists failure before queuing exactly one recovery and ignores replay',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'recovery-contract-'));
  const app=await createApp({databasePath:join(directory,'db.sqlite'),storagePath:join(directory,'files'),internalToken:'recovery-test',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const stamp='2026-12-05T00:00:00.000Z';
  await app.store.createTask({id:'task',title:'Recovery',requirement:'Complete the task',revision:0,messages:[],createdAt:stamp,updatedAt:stamp,graph:{schemaVersion:2,nodes:[{id:'image',type:'text.template',position:{x:0,y:0},data:{label:'text',config:{template:'hello'}}}],edges:[]}});
  const {run:parent}=await app.store.admitChat('task',{message:'Finish the task',requestId:'start'});
  await app.store.claimRun(parent.id);
  await app.store.createRun({id:'child',taskId:'task',operation:'execute',scope:'all',status:'queued',parentRunId:parent.id,goalId:parent.goalId,inputRevision:0,createdAt:stamp,updatedAt:stamp});
  assert(await app.store.claimRun('child'));
  const payload={status:'failed',message:'Invalid size',failure};
  const post=()=>app.inject({method:'POST',url:'/internal/tasks/task/runs/child/completion',headers:{'x-internal-token':'recovery-test'},payload});
  const result=await post();assert.equal(result.statusCode,200,result.body);
  assert.deepEqual((await app.store.getRun('child') as any).failure,failure);
  const resumes=(await app.store.listRuns('task')).filter(r=>r.operation==='resume');
  assert.equal(resumes.length,1);
  assert.equal((await post()).statusCode,200);
  assert.equal((await app.store.listRuns('task')).filter(r=>r.operation==='resume').length,1);
  const malformed=await app.inject({method:'POST',url:'/internal/tasks/task/runs/child/completion',headers:{'x-internal-token':'recovery-test'},payload:{...payload,failure:{...failure,recovery:'blind_retry'}}});
  assert.equal(malformed.statusCode,400);
});
