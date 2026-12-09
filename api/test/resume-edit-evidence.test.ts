import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {executionEvidenceScope} from '../src/activity.js';

const scope=createHash('sha256').update(JSON.stringify(['bind_input',[['bind_input','input','files']]])).digest('hex');
async function fixture(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'resume-edit-evidence-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Synthetic resume correction'}})).json();
  const owner=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'Prepare input'}})).json().run;
  assert(await app.store.claimRun(owner.id));
  const revision=async()=>(await app.store.getTask(task.id))!.revision;
  await app.store.command(task.id,{commandId:'seed',parentRunId:owner.id,expectedRevision:await revision(),operations:[{type:'add_node',node:{id:'input',type:'input',position:{x:0,y:0},data:{label:'Input'}}}]});
  const emit=(runId:string,payload:object)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${runId}/events`,headers:{'x-internal-token':'local'},payload});
  const fail=(runId:string,toolCallId:string,submission='not_sent',toolName='bind_input',evidenceScope=scope)=>emit(runId,{id:runId+':'+toolCallId,type:'tool.failed',toolName,toolCallId,problem:{code:toolName==='run_nodes'?'REVISION_CONFLICT':'INVALID_ASSET',message:'Safe synthetic preflight failure',submission,scope:evidenceScope}});
  const save=async(runId:string,commandId:string)=>app.store.command(task.id,{commandId,parentRunId:runId,expectedRevision:await revision(),operations:[{type:'bind_input',id:'input',inputName:'files',value:{type:'constant',content:[]}}]});
  let sequence=0;
  const execute=async(parentRunId:string)=>{
    const id='execution-'+(++sequence),stamp=new Date().toISOString();
    return app.store.createInternalRun({id,taskId:task.id,parentRunId,operation:'execute',scope:'node',nodeId:'input',status:'queued',inputRevision:await revision(),createdAt:stamp,updatedAt:stamp},id,await revision());
  };
  const resume=async()=>{
    const child=await execute(owner.id);assert(await app.store.claimRun(child.id));await app.store.finishRun(child.id,'failed');
    const next=(await app.store.listRuns(task.id)).find(run=>run.operation==='resume'&&run.status==='queued')!;
    assert(next);assert.equal(next.parentRunId,child.id);assert(await app.store.claimRun(next.id));return next;
  };
  const complete=(runId:string,id:string,commandId:string,refs:unknown,extra={})=>emit(runId,{id,type:'tool.completed',toolName:'bind_input',toolCallId:id,commandId,resolutionScope:scope,resolvesToolCalls:refs,...extra});
  return {app,task,owner,emit,fail,save,execute,resume,complete,revision};
}

test('a claimed resume can resolve its parent chat graph failure through an intervening execution',async t=>{
  const {app,task,owner,fail,save,resume,complete}=await fixture(t);
  assert.equal((await fail(owner.id,'shared-call')).statusCode,200);
  const next=await resume();
  assert.equal((await fail(next.id,'shared-call')).statusCode,200);
  await save(next.id,'corrected');
  const event=await complete(next.id,'correction','corrected',[{runId:owner.id,toolCallId:'shared-call'}]);
  assert.equal(event.statusCode,200,event.body);
  let issues=(await app.store.activityDetail(task.id,'goal:'+owner.goalId)).issues;
  assert.equal(issues.find(issue=>issue.runId===owner.id)?.state,'resolved');
  assert.equal(issues.find(issue=>issue.runId===next.id)?.state,'open');
  const context=await app.store.canvasContext(task.id,{nodeLimit:25,includeDetails:true});
  assert(!context.control.diagnostics.items.some(issue=>issue.runId===owner.id));
  const own=await complete(next.id,'own-correction','corrected',[{runId:next.id,toolCallId:'shared-call'}],{resolvesToolCallIds:['shared-call']});
  assert.equal(own.statusCode,200,own.body);
  issues=(await app.store.activityDetail(task.id,'goal:'+owner.goalId)).issues;
  assert.equal(issues.find(issue=>issue.runId===next.id)?.state,'resolved');
});

test('qualified graph resolution rejects siblings, other goals, unknown writes and old receipts',async t=>{
  const {app,task,owner,fail,save,resume,complete,revision}=await fixture(t);
  assert.equal((await fail(owner.id,'unknown','unknown')).statusCode,200);
  const stamp=new Date().toISOString();
  for(const [id,goalId] of [['sibling',owner.goalId],['other-goal','foreign-goal']]){
    await app.store.createRun({id,taskId:task.id,goalId,operation:'chat',status:'queued',inputRevision:await revision(),createdAt:stamp,updatedAt:stamp});
    assert.equal((await fail(id,'rejected')).statusCode,200);
  }
  const next=await resume();await save(next.id,'before-late-failure');
  assert.equal((await fail(owner.id,'late')).statusCode,200);
  for(const [id,runId,toolCallId] of [['sibling-ref','sibling','rejected'],['goal-ref','other-goal','rejected'],['unknown-ref',owner.id,'unknown'],['replayed',owner.id,'late']]){
    const rejected=await complete(next.id,id,'before-late-failure',[{runId,toolCallId}]);assert.equal(rejected.statusCode,400,rejected.body);
  }
});

test('an ordinary chat cannot resolve another chat even when it explicitly names that parent',async t=>{
  const {app,task,owner,fail,save,complete,revision}=await fixture(t);
  assert.equal((await fail(owner.id,'rejected')).statusCode,200);
  const stamp=new Date().toISOString();
  await app.store.createRun({id:'new-chat',taskId:task.id,goalId:owner.goalId,parentRunId:owner.id,operation:'chat',status:'queued',inputRevision:await revision(),createdAt:stamp,updatedAt:stamp});
  assert(await app.store.claimRun('new-chat'));await save('new-chat','other-chat-correction');
  assert.equal((await complete('new-chat','new-chat-event','other-chat-correction',[{runId:owner.id,toolCallId:'rejected'}])).statusCode,400);
});

test('a resume parent link across goal boundaries cannot authorize origin resolution',async t=>{
  const {app,task,owner,fail,save,complete,revision}=await fixture(t);
  const stamp=new Date().toISOString();
  await app.store.createRun({id:'prior-goal-chat',taskId:task.id,goalId:'prior-goal',operation:'chat',status:'queued',inputRevision:await revision(),createdAt:stamp,updatedAt:stamp});
  assert.equal((await fail('prior-goal-chat','rejected')).statusCode,200);
  const resumeTime=new Date().toISOString();
  await app.store.createRun({id:'cross-goal-resume',taskId:task.id,goalId:owner.goalId,parentRunId:'prior-goal-chat',operation:'resume',status:'queued',inputRevision:await revision(),createdAt:resumeTime,updatedAt:resumeTime});
  assert(await app.store.claimRun('cross-goal-resume'));await save('cross-goal-resume','cross-goal-correction');
  const rejected=await complete('cross-goal-resume','cross-goal-event','cross-goal-correction',[{runId:'prior-goal-chat',toolCallId:'rejected'}]);
  assert.equal(rejected.statusCode,400,rejected.body);
});

test('a current resume admission resolves ancestor run_nodes refusal only for its actual execution scope',async t=>{
  const {app,task,owner,emit,fail,execute,resume}=await fixture(t);
  const evidenceScope=executionEvidenceScope({scope:'node',nodeId:'input'});
  assert.equal((await fail(owner.id,'execution-refused','not_sent','run_nodes',evidenceScope)).statusCode,200);
  assert.equal((await fail(owner.id,'unknown-execution','unknown','run_nodes',evidenceScope)).statusCode,200);
  const oldAdmission=await execute(owner.id);
  const next=await resume();const admitted=await execute(next.id);
  const completed=(id:string,relatedRunId:string,resolutionScope=evidenceScope,toolCallId='execution-refused')=>emit(next.id,{id,type:'tool.completed',toolName:'run_nodes',toolCallId:id,relatedRunId,resolutionScope,resolvesToolCalls:[{runId:owner.id,toolCallId}]});
  assert.equal((await completed('wrong-owner',oldAdmission.id)).statusCode,400);
  assert.equal((await completed('wrong-scope',admitted.id,'f'.repeat(64))).statusCode,400);
  assert.equal((await completed('unknown-ref',admitted.id,evidenceScope,'unknown-execution')).statusCode,400);
  const accepted=await completed('admitted',admitted.id);assert.equal(accepted.statusCode,200,accepted.body);
  const issues=(await app.store.activityDetail(task.id,'goal:'+owner.goalId)).issues;
  assert.equal(issues.find(issue=>issue.toolCallId==='execution-refused')?.state,'resolved');
  assert.equal(issues.find(issue=>issue.toolCallId==='unknown-execution')?.state,'open');
});

test('qualified references require strict bounded run and tool-call identities',async t=>{
  const {owner,fail,save,resume,complete}=await fixture(t);
  assert.equal((await fail(owner.id,'rejected')).statusCode,200);
  const next=await resume();await save(next.id,'corrected');
  for(const refs of [[],[{runId:owner.id}],[{runId:'',toolCallId:'rejected'}],[{runId:owner.id,toolCallId:'rejected',private:'secret'}],Array.from({length:101},()=>({runId:owner.id,toolCallId:'rejected'}))]){
    const rejected=await complete(next.id,'invalid-'+JSON.stringify(refs).length,'corrected',refs);assert.equal(rejected.statusCode,400,rejected.body);
  }
});
