import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {executionEvidenceScope} from '../src/activity.js';

test('公开任务列表按目标聚合且读取不改变任务或创建运行',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'activity-api-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'通用项目'}})).json();
  const base=`/api/tasks/${task.id}`;
  for(const message of ['做一组配图','补充本次要求'])assert.equal((await app.inject({method:'POST',url:base+'/chat',payload:{message}})).statusCode,200);
  const before=(await app.inject({url:base})).json();
  const list=await app.inject({url:base+'/activities'});assert.equal(list.statusCode,200,list.body);
  assert.equal(list.json().activities.length,1);
  const activity=list.json().activities[0];assert.equal(activity.status,'queued');
  const detail=await app.inject({url:base+'/activities/'+encodeURIComponent(activity.id)});assert.equal(detail.statusCode,200,detail.body);
  assert.equal(detail.json().requirements.length,2);
  assert.equal((await app.inject({url:base+'/activities/'+encodeURIComponent(activity.id)+'/diagnostics'})).statusCode,200);
  const after=(await app.inject({url:base})).json();assert.equal(after.task.revision,before.task.revision);assert.equal(after.runs.length,before.runs.length);
  assert.equal((await app.inject({url:base+'/activities?limit=0'})).statusCode,400);
  assert.equal((await app.inject({url:base+'/activities?cursor=garbage'})).statusCode,400);
  const other=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'其他项目'}})).json();
  assert.equal((await app.inject({url:`/api/tasks/${other.id}/activities/${encodeURIComponent(activity.id)}`})).statusCode,404);
});

test('解决关联必须匹配实际提交，原因持久化时即脱敏，重复回调不重复计数',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'activity-events-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'本次任务'}})).json();
  const owner=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'按要求继续'}})).json().run;
  assert(await app.store.claimRun(owner.id));
  const scope=executionEvidenceScope({scope:'all'});const auth={'x-internal-token':'local'};
  const emit=(payload:object)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${owner.id}/events`,headers:auth,payload});
  const failed={id:'error',type:'tool.failed',toolName:'run_nodes',toolCallId:'rejected',problem:{code:'REVISION_CONFLICT',message:'api_key=secret C:\\private\\file.txt data:image/png;base64,AAAA',submission:'not_sent',scope}};
  assert.equal((await emit(failed)).statusCode,200);assert.equal((await emit(failed)).statusCode,200);
  assert.equal((await emit({...failed,id:'error-replayed'})).statusCode,200);
  const child=await app.store.createInternalRun({id:'child',taskId:task.id,operation:'execute',status:'queued',scope:'all',parentRunId:owner.id,inputRevision:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()},'child-request',(await app.store.getTask(task.id))!.revision);
  const complete={id:'ok',type:'tool.completed',toolName:'run_nodes',toolCallId:'accepted',relatedRunId:child.id,resolvesToolCallIds:['rejected'],resolutionScope:scope};
  assert.equal((await emit({...complete,resolutionScope:'f'.repeat(64)})).statusCode,400);
  assert.equal((await emit(complete)).statusCode,200);
  const activity=(await app.store.listActivities(task.id)).activities[0];assert.equal(activity.resolvedIssueCount,1);assert.equal(activity.pendingIssueCount,0);
  const diagnostics=JSON.stringify(await app.store.activityDiagnostics(task.id,activity.id));
  assert.equal(diagnostics.includes('secret'),false);assert.equal(diagnostics.includes('AAAA'),false);assert.equal(diagnostics.includes('private'),false);
  assert.equal((await app.store.listConversationEvents(task.id)).length,3);
});

test('attention filter includes a failed task even when there is no user action',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'activity-attention-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Project'}})).json();
  const base=`/api/tasks/${task.id}`;
  const run=(await app.inject({method:'POST',url:base+'/chat',payload:{message:'Summarize the project'}})).json().run;
  assert(await app.store.claimRun(run.id));
  await app.store.finishRun(run.id,'failed','Local processing failed');
  const result=await app.inject({url:base+'/activities?status=attention'});
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(result.json().activities.map(({status,pendingIssueCount}:{status:string;pendingIssueCount:number})=>({status,pendingIssueCount})),
    [{status:'failed',pendingIssueCount:0}]);
});

test('current activity reports a project-wide dispatch fence until the original run reconciles',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'activity-dispatch-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Project'}})).json();
  const base=`/api/tasks/${task.id}`;
  const chat=async(message:string)=>(await app.inject({method:'POST',url:base+'/chat',payload:{message}})).json().run;
  const enqueue=async(id:string,parentRunId:string)=>{
    const now=new Date().toISOString(),revision=(await app.store.getTask(task.id))!.revision;
    return app.store.createInternalRun({id,taskId:task.id,operation:'execute',status:'queued',scope:'all',parentRunId,
      inputRevision:revision,createdAt:now,updatedAt:now},id,revision);
  };
  const old=await chat('Start the first task');
  assert(await app.store.claimRun(old.id));
  const external=await enqueue('old-execution',old.id);
  assert(await app.store.claimRun(external.id));
  await app.store.finishRun(external.id,'unknown','Dispatch uncertain','dispatch_unconfirmed');
  await app.store.stopGoal(task.id);
  const current=await chat('Start a new task');
  assert(await app.store.claimRun(current.id));
  await assert.rejects(enqueue('new-execution',current.id),{code:'EXECUTION_UNCONFIRMED'});
  for(const id of ['fence-first','fence-repeat']){
    const event=await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${current.id}/events`,headers:{'x-internal-token':'local'},
      payload:{id,type:'tool.failed',toolName:'run_nodes',toolCallId:id,problem:{code:'EXECUTION_UNCONFIRMED',
        message:'An earlier dispatch must be verified',submission:'unknown',scope:executionEvidenceScope({scope:'all'})}}});
    assert.equal(event.statusCode,200,event.body);
  }
  const detail=()=>app.store.activityDetail(task.id,'goal:'+current.goalId);
  const fenced=await detail();
  assert.equal(fenced.status,'needs_verification');
  assert.equal(fenced.unresolvedSubmission,true);
  assert.equal(fenced.pendingIssueCount,1);
  assert.deepEqual(fenced.issues.filter(issue=>issue.needsUserAction).map(issue=>issue.code),['EXECUTION_UNCONFIRMED']);
  assert.match(fenced.reportSignature!,/^[a-f0-9]{64}$/);
  const marker=(id:string,signature:string,goalId=current.goalId,toolName='delivery.task_summary')=>app.inject({method:'POST',
    url:`/internal/tasks/${task.id}/runs/${current.id}/events`,headers:{'x-internal-token':'local','accept-language':'en'},
    payload:{id,type:'status',toolName,summaryEvidence:{goalId,signature}}});
  assert.equal((await marker('bad-marker',fenced.reportSignature!,old.goalId)).json().error.code,'TASK_SUMMARY_STALE');
  const recorded=await marker('summary',fenced.reportSignature!);
  assert.equal(recorded.statusCode,200,recorded.body);
  assert.deepEqual(recorded.json().summaryEvidence,{goalId:current.goalId,signature:fenced.reportSignature});
  assert.equal((await detail()).reportSignature,fenced.reportSignature,'the summary marker does not change the facts');
  assert.equal((await marker('wrong-tool',fenced.reportSignature!,current.goalId,'delivery.status')).statusCode,400);
  const taskBefore=await app.store.getTask(task.id);
  assert(await app.store.completeExecution(task.id,external.id,'succeeded'));
  const during=await detail();
  assert.equal(during.updatedAt,fenced.updatedAt);
  assert.deepEqual(during.runs,fenced.runs);
  assert.notEqual(during.reportSignature,fenced.reportSignature,'the earlier receipt changed the current goal facts');
  assert.equal((await app.store.getTask(task.id))?.revision,taskBefore?.revision);
  const saveSummary=(signature:string,text:string,operations:object[]=[],runId=current.id)=>app.inject({method:'POST',
    url:`/internal/tasks/${task.id}/actions`,headers:{'x-internal-token':'local','accept-language':'en'},
    payload:{expectedRevision:taskBefore!.revision,operations,message:{runId,text,refs:[]},
      expectedSummaryEvidence:{goalId:current.goalId,signature}}});
  const staleText=await saveSummary(fenced.reportSignature!,'The earlier request still needs verification.');
  assert.equal(staleText.statusCode,409,staleText.body);
  assert.equal(staleText.json().error.code,'TASK_SUMMARY_STALE');
  const wrongOwner=await saveSummary(during.reportSignature!,'Wrong owner',[],old.id);
  assert.equal(wrongOwner.statusCode,409,wrongOwner.body);
  assert.equal(wrongOwner.json().error.code,'TASK_SUMMARY_STALE');
  const mixed=await saveSummary(during.reportSignature!,'Guarded canvas edit',[
    {type:'add_node',node:{id:'prohibited',type:'text.template',position:{x:0,y:0},data:{label:'Prohibited edit'}}},
  ]);
  assert.equal(mixed.statusCode,400,mixed.body);
  assert.deepEqual(await app.store.getTask(task.id),taskBefore,'rejected summaries change neither text nor canvas');
  const refreshed=await saveSummary(during.reportSignature!,'The earlier request has been reconciled.');
  assert.equal(refreshed.statusCode,200,refreshed.body);
  assert.equal(refreshed.json().messages.at(-1).text,'The earlier request has been reconciled.');
  assert.deepEqual(refreshed.json().graph,taskBefore?.graph);
  assert.equal((await detail()).reportSignature,during.reportSignature);
  const stale=await marker('stale-marker',fenced.reportSignature!);
  assert.equal(stale.statusCode,409,stale.body);
  assert.equal(stale.json().error.code,'TASK_SUMMARY_STALE');
  assert.match(stale.json().error.message,/changed/i);
  assert.deepEqual((await app.store.listConversationEvents(task.id)).filter(event=>event.toolName==='delivery.task_summary').map(event=>event.id),['summary']);
  await app.store.finishRun(current.id,'succeeded');
  const reconciled=await detail();
  assert.equal(reconciled.status,'needs_plan');
  assert.equal(reconciled.unresolvedSubmission,false);
  assert.equal(reconciled.pendingIssueCount,0);
  assert.equal(reconciled.reportSignature,during.reportSignature,'normal coordinator finish does not invalidate a summary');
  assert.equal(reconciled.issues.filter(issue=>issue.code==='EXECUTION_UNCONFIRMED').length,2);
});
