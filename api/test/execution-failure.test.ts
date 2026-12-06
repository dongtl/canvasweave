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
  for(const code of ['INPUT_VALIDATION_FAILED','EXECUTION_DEPENDENCY_UNAVAILABLE','EXECUTION_PRECHECK_FAILED','MODEL_SNAPSHOT_REQUIRED','TASK_NOT_FOUND','INVALID_REVISION']) {
    const event={id:'diagnosis',type:'tool.failed',toolName:'run_nodes',toolCallId:'check',problem:{code,message:'Validation failed before submission',submission:'not_sent',scope:'a'.repeat(64)}};
    assert.equal(validateConversationEvent(event).problem?.submission,'not_sent');
  }
});

test('the activity event log restores typed pre-admission rejections without implying a submission',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'admission-evidence-'));
  const app=await createApp({databasePath:join(directory,'db'),storagePath:join(directory,'files'),internalToken:'admission-test',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Read admission evidence'}})).json();
  const {run}=await app.store.admitChat(task.id,{message:'Continue',requestId:'start'});
  const codes=['MODEL_SNAPSHOT_REQUIRED','TASK_NOT_FOUND','INVALID_REVISION'];
  for(const code of codes){
    const response=await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${run.id}/events`,
      headers:{'x-internal-token':'admission-test'},payload:{id:code,type:'tool.failed',toolName:'run_nodes',toolCallId:code,
        problem:{code,message:'Rejected before admission',submission:'not_sent',scope:'c'.repeat(64)}}});
    assert.equal(response.statusCode,200,response.body);
  }
  const result=await app.inject({method:'GET',url:`/api/tasks/${task.id}/conversation-events`});
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(result.json().events.map((event:any)=>[event.problem.code,event.problem.submission]),codes.map(code=>[code,'not_sent']));
});

test('explicit review cannot rewrite goal constraints or plan through the API',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'review-authority-'));
  const app=await createApp({databasePath:join(directory,'db.sqlite'),storagePath:join(directory,'files'),internalToken:'review-test',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const stamp='2026-12-05T00:00:00.000Z';
  await app.store.createTask({id:'task',title:'Review',requirement:'Keep original constraints',revision:0,messages:[],createdAt:stamp,updatedAt:stamp,graph:{schemaVersion:2,nodes:[],edges:[]}});
  const {run:parent}=await app.store.admitChat('task',{message:'Review only',requestId:'review'});
  await app.store.claimRun(parent.id);
  await app.store.createRun({id:'review',taskId:'task',operation:'chat',status:'running',goalId:parent.goalId,inputRevision:0,createdAt:stamp,updatedAt:stamp,deliveryReview:{mode:'full',sourceGoalId:parent.goalId!,scopeHash:'scope'}});
  const before=await app.store.workspace('task');
  for(const change of [{constraints:['Replace original user constraints']},{plan:[]}]) {
    const response=await app.inject({method:'POST',url:'/internal/tasks/task/goal',headers:{'x-internal-token':'review-test'},payload:{parentRunId:'review',status:'active',...change}});
    assert.equal(response.statusCode,409,response.body);
    assert.equal(response.json().error.code,'DELIVERY_REVIEW_ONLY');
  }
  assert.deepEqual((await app.store.workspace('task')).goal?.constraints,before.goal?.constraints);
  assert.deepEqual((await app.store.workspace('task')).goal?.plan,before.goal?.plan);
});

test('run projections distinguish unidentified dispatch from acknowledged node-scoped uncertainty',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'dispatch-scope-'));
  const app=await createApp({databasePath:join(directory,'db.sqlite'),storagePath:join(directory,'files'),internalToken:'scope-test',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const stamp='2026-12-05T00:00:00.000Z';
  for(const identified of [false,true]){
    const taskId='task-'+identified,runId='run-'+identified;
    await app.store.createTask({id:taskId,title:'Dispatch scope',requirement:'Keep scope',revision:0,messages:[],createdAt:stamp,updatedAt:stamp,graph:{schemaVersion:2,nodes:[{id:'text',type:'text.template',position:{x:0,y:0},data:{label:'Text',config:{template:'text'}}}],edges:[]}});
    const {run:parent}=await app.store.admitChat(taskId,{message:'Start',requestId:'start'});await app.store.claimRun(parent.id);
    await app.store.createRun({id:runId,taskId,operation:'execute',status:'queued',parentRunId:parent.id,goalId:parent.goalId,inputRevision:0,createdAt:stamp,updatedAt:stamp});assert(await app.store.claimRun(runId));
    if(identified){
      await app.store.upsertNodeRun({id:'record-'+identified,runId,taskId,nodeId:'text',nodeType:'text.template',definitionVersion:1,status:'unknown',inputs:{},startedAt:stamp});
      const response=await app.inject({method:'POST',url:`/internal/tasks/${taskId}/runs/${runId}/completion`,headers:{'x-internal-token':'scope-test'},payload:{status:'unknown',message:'Node-scoped result pending'}});
      assert.equal(response.statusCode,200,response.body);
    }else await app.store.finishRun(runId,'unknown','Dispatch acknowledgement missing','dispatch_unconfirmed');
    assert.equal((await app.store.listRuns(taskId)).find(r=>r.id===runId)?.dispatchUnconfirmed,!identified);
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
