import test from 'node:test';
import assert from 'node:assert/strict';
import {mockAgentHttp} from './helpers/agent-http.js';
import {createApp} from '../src/app.js';
import {canvasFixture,slot} from './helpers/canvas.js';

const headers={'x-internal-token':'canvas-test-token'};
const editPath='/canvas-images/'+encodeURIComponent(slot)+'/edit';
const editInput={baseAssetId:'one',prompt:'Change the background to blue'};
const pay={operation:'execute',scope:'node',nodeId:'src'};

for(const claimed of [false,true])test(`goal stop owns an Agent image edit when claimed=${claimed}`,async t=>{
  const {app,call,asset,record,ref}=await canvasFixture(t);
  const {run:parent}=await app.store.admitChat('project',{message:'Edit this image',requestId:'parent'});
  await app.store.claimRun(parent.id);
  const result=await app.inject({method:'POST',url:'/internal/tasks/project'+editPath,headers,
    payload:{...editInput,expectedRevision:1,requestId:'agent-edit',parentRunId:parent.id}});
  assert.equal(result.statusCode,200,result.body);
  const {run,nodeId}=result.json();
  const human=await call('POST',editPath,{...editInput,prompt:'Keep the background and change the border',expectedRevision:2,requestId:'human-edit'});
  if(claimed)assert(await app.store.claimRun(run.id));
  await call('POST','/goal/stop',{expectedGoalId:parent.goalId});
  assert.equal(run.goalId,parent.goalId);
  assert.equal(run.parentRunId,parent.id);
  assert.equal((await app.store.getSnapshot(run.id))?.run.goalId,parent.goalId);
  assert.equal((await app.store.getSnapshot(run.id))?.admission?.source,'agent');
  assert.equal(human.run.goalId,undefined);
  assert(await app.store.claimRun(human.run.id));
  const stopped=await app.store.getRun(run.id);
  assert(stopped?.cancelRequestedAt);
  assert.equal(stopped.status,claimed?'running':'interrupted');
  assert.equal(await app.store.claimRun(run.id),false);
  if(claimed){
    await app.startWorker();
    assert.equal((await app.store.getRun(run.id))?.status,'unknown');
    await asset('late-candidate','generated',nodeId,9);
    await record(run.id,nodeId,'image.edit',{image:ref('one',7)},{images:[ref('late-candidate',9)]});
    const completion=await app.inject({method:'POST',url:`/internal/tasks/project/runs/${run.id}/completion`,headers,payload:{status:'succeeded'}});
    assert.equal(completion.statusCode,200,completion.body);
    const images=(await call('GET','/canvas-images')).images;
    const image=images.find((view:any)=>view.id===slot);
    assert.equal(image.current.assetId,'one');
    assert(image.versions.some((v:any)=>v.assetId==='late-candidate'&&v.assetVersion===9&&v.candidate));
    assert.equal((await app.store.workspace('project')).goal?.status,'stopped');
    assert.equal((await app.store.listRuns('project')).filter(r=>r.operation==='resume').length,0);
  }
});

test('restart before a NodeRun fences pending and new submissions until authoritative completion',async t=>{
  const {app,call,databasePath,files}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const original=await call('POST','/runs',pay);
  const queued=await call('POST','/runs',pay);
  await app.store.claimRun(original.id);
  const captured=await app.store.getSnapshot(original.id);
  await app.close();
  const restarted=await createApp({databasePath,fileStore:files,internalToken:headers['x-internal-token'],workerEnabled:false});
  try {
  await restarted.startWorker();
  assert.equal((await restarted.store.getRun(original.id))?.status,'unknown');
  const retry=await restarted.inject({method:'POST',url:'/api/tasks/project/runs',payload:pay});
  assert.equal(retry.statusCode,409,retry.body);
  assert.equal(await restarted.store.claimRun(queued.id),false);
  assert.equal((await restarted.store.getRun(queued.id))?.status,'interrupted');
  assert.equal((await restarted.inject({method:'DELETE',url:'/api/tasks/project'})).statusCode,409);
  const completion=(task:string,id:string,status:string,auth:Record<string,string>=headers)=>restarted.inject({
    method:'POST',url:`/internal/tasks/${task}/runs/${id}/completion`,headers:auth,payload:{status}});
  assert.equal((await completion('project',original.id,'succeeded',{})).statusCode,401);
  assert.equal((await completion('another',original.id,'succeeded')).statusCode,404);
  assert.equal((await completion('project',original.id,'queued')).statusCode,400);
  await restarted.store.upsertNodeRun({id:'late-node',runId:original.id,taskId:'project',nodeId:'src',
    nodeType:'image.generate',definitionVersion:1,status:'succeeded',inputs:{},config:{},outputs:{},startedAt:new Date().toISOString()});
  assert.equal((await restarted.store.getRun(original.id))?.status,'unknown','one node cannot confirm the complete run');
  assert.equal((await completion('project',original.id,'succeeded')).statusCode,200);
  assert.equal((await completion('project',original.id,'succeeded')).statusCode,200);
  assert.equal((await completion('project',original.id,'failed')).statusCode,409);
  assert.deepEqual((await restarted.store.listRunEvents(original.id)).map(e=>e.status),['queued','running','unknown','succeeded']);
  assert.equal((await restarted.store.getRun(original.id))?.error,undefined);
  assert.deepEqual(await restarted.store.getSnapshot(original.id),captured);
  assert.equal((await restarted.inject({method:'POST',url:'/api/tasks/project/runs',payload:pay})).statusCode,200);
  } finally {await restarted.close();}
});

test('legacy startup interruption with a live node protects deletion and can reconcile',async t=>{
  const {app,call}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const run=await call('POST','/runs',pay);await app.store.claimRun(run.id);
  await app.store.upsertNodeRun({id:'pending',taskId:'project',runId:run.id,nodeId:'src',nodeType:'image.generate',
    definitionVersion:1,status:'running',inputs:{},config:{},startedAt:new Date().toISOString()});
  await app.store.finishRun(run.id,'interrupted');
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    await db.exec("UPDATE media_workflow_run_events SET reason='startup_recovery' WHERE run_id=? AND status='interrupted'",[run.id]);
  });
  await app.startWorker();
  assert.equal((await app.store.getRun(run.id))?.status,'unknown');
  assert.equal((await app.inject({method:'DELETE',url:'/api/tasks/project'})).statusCode,409);
  const late=await app.inject({method:'POST',url:`/internal/tasks/project/runs/${run.id}/completion`,headers,payload:{status:'failed',message:'Final failure'}});
  assert.equal(late.statusCode,200,late.body);
  assert.equal((await app.inject({method:'DELETE',url:'/api/tasks/project'})).statusCode,409,'an outstanding provider node still owns its evidence');
});

test('Agent admitted on the original HTTP request may complete after recovery before its first node',async t=>{
  const {app,call,databasePath,files}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const original=await call('POST','/runs',pay);
  await app.close();
  const admitted=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let calls=0;
  mockAgentHttp(t,async(url,options)=>{
    if(url.pathname==='/ready')return Response.json({});
    assert.equal(JSON.parse(String(options.body)).run.id,original.id);
    calls++;admitted.resolve();await release.promise;
    return Response.json({status:'succeeded'});
  });
  const worker=await createApp({databasePath,fileStore:files,workerEnabled:false,internalToken:headers['x-internal-token'],
    agentUrl:'http://agent.fixture'});
  const execution=worker.processNextRun();
  try{
    await admitted.promise;
    await worker.startWorker();
    assert.equal((await worker.store.getRun(original.id))?.status,'unknown');
    assert.equal((await worker.inject({method:'POST',url:'/api/tasks/project/runs',payload:pay})).statusCode,409);
    release.resolve();await execution;
    assert.equal((await worker.store.getRun(original.id))?.status,'succeeded');
    assert.equal(calls,1);
  }finally{release.resolve();await execution;await worker.close();}
});

for(const operation of ['chat','delegate','resume'] as const)test(`recovered ${operation} cannot admit children or change the graph`,async t=>{
  const {app}=await canvasFixture(t);
  const {run:chat}=await app.store.admitChat('project',{message:'Work',requestId:'goal'});
  let parent=chat;
  if(operation==='delegate'){
    parent=(await app.store.delegate('project',{parentRunId:chat.id,requestId:'delegate',role:'reviewer',title:'Review',instructions:'Review'})).run;
  }else if(operation==='resume'){
    parent={...chat,id:'resume',operation};await app.store.createRun(parent);
  }
  await app.store.claimRun(parent.id);await app.startWorker();
  assert.equal((await app.store.getRun(parent.id))?.status,'interrupted');
  const post=(path:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:'/internal/tasks/project/'+path,headers,payload:{...payload,parentRunId:parent.id,expectedRevision:1}});
  assert.equal((await post(editPath.slice(1),{...editInput,requestId:'late-edit'})).statusCode,409);
  assert.equal((await post('runs',{scope:'node',nodeId:'final',requestId:'late-run'})).statusCode,409);
  assert.equal((await post('commands',{commandId:'late-command',operations:[]})).statusCode,409);
  assert.equal((await post('actions',{operations:[]})).statusCode,409);
  const identityHeaders={...headers,'x-request-id':parent.id};
  const staleWrite=(path:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:'/internal/tasks/project/'+path,headers:identityHeaders,payload});
  assert.equal((await staleWrite('actions',{expectedRevision:1,operations:[]})).statusCode,409);
  assert.equal((await staleWrite('workspace/entries',{kind:'note',title:'late',content:'late'})).statusCode,409);
  assert.equal((await app.store.getTask('project'))?.revision,1);
});

test('an orphaned legacy Agent edit recovers parent ownership before the queue is eligible',async t=>{
  const {app}=await canvasFixture(t);
  const {run:parent}=await app.store.admitChat('project',{message:'Edit',requestId:'goal'});
  await app.store.claimRun(parent.id);
  const response=await app.inject({method:'POST',url:'/internal/tasks/project'+editPath,headers,payload:{
    ...editInput,parentRunId:parent.id,expectedRevision:1,requestId:'legacy-edit'}});
  assert.equal(response.statusCode,200,response.body);
  const {run}=response.json();
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    await db.exec("UPDATE media_workflow_runs SET body=json_remove(body,'$.goalId'),input_snapshot=json_remove(input_snapshot,'$.run.goalId') WHERE id=?",[run.id]);
  });
  await app.store.stopGoal('project',parent.goalId);
  await app.startWorker();
  assert.equal((await app.store.getRun(run.id))?.goalId,parent.goalId);
  assert.equal((await app.store.getRun(run.id))?.status,'interrupted');
  assert.equal(await app.store.claimRun(run.id),false);
});

test('recovery waits for an admitted edit instead of replaying its interrupted resume',async t=>{
  const {app}=await canvasFixture(t);
  const {run:chat}=await app.store.admitChat('project',{message:'Edit',requestId:'goal'});
  await app.store.claimRun(chat.id);await app.store.finishRun(chat.id,'succeeded');
  const resume={...chat,id:'interrupted-resume',operation:'resume' as const};
  await app.store.createRun(resume);await app.store.claimRun(resume.id);
  const edit=await app.inject({method:'POST',url:'/internal/tasks/project'+editPath,headers,payload:{
    ...editInput,parentRunId:resume.id,expectedRevision:1,requestId:'before-restart'}});
  assert.equal(edit.statusCode,200,edit.body);
  const child=edit.json().run;
  await app.startWorker();
  assert.equal((await app.store.getRun(child.id))?.status,'queued');
  assert.equal(await app.store.nextQueued('chat'),undefined);
  assert(await app.store.claimRun(child.id));await app.store.finishRun(child.id,'succeeded');
  assert.equal((await app.store.nextQueued('chat'))?.parentRunId,child.id);
});

test('legacy ambiguous dispatch stays fenced after its first late node and a second restart',async t=>{
  const {app,call,record}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const run=await call('POST','/runs',{operation:'execute',scope:'all'});
  const queued=await call('POST','/runs',pay);
  await app.store.claimRun(run.id);
  await app.store.finishRun(run.id,'unknown','API shutdown interrupted the wait; verify Agent result before retrying');
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    // Old API used this same reason for both a transport loss and a real final result.
    await db.exec("UPDATE media_workflow_run_events SET reason='finished' WHERE run_id=? AND status='unknown'",[run.id]);
  });
  await app.startWorker();
  await call('POST','/runs',pay,409);
  await record(run.id,'src','image.generate',{},{images:[]});
  await app.store.interruptOrphans();
  await call('POST','/runs',{...pay,nodeId:'grid'},409);
  assert.equal(await app.store.claimRun(queued.id),false);
  assert.equal((await app.store.getRun(run.id))?.status,'unknown');
});

for(const via of ['expert','run'])test(`expert attempt cancellation via ${via} owns queued and already claimed edits`,async t=>{
  const {app,call,asset,record,ref}=await canvasFixture(t);
  const {run:chat}=await app.store.admitChat('project',{message:'Edit',requestId:'goal'});
  await app.store.claimRun(chat.id);
  const {agentTask,run:delegate}=await app.store.delegate('project',{parentRunId:chat.id,requestId:'expert',role:'reviewer',title:'Edit',instructions:'Edit'});
  await app.store.claimRun(delegate.id);
  const edit=async(requestId:string,expectedRevision:number)=>{
    const res=await app.inject({method:'POST',url:'/internal/tasks/project'+editPath,headers,payload:{
      ...editInput,prompt:'Apply edit '+requestId,parentRunId:delegate.id,requestId,expectedRevision}});
    assert.equal(res.statusCode,200,res.body);return res.json();
  };
  const paid=await edit('claimed',1);assert(await app.store.claimRun(paid.run.id));
  const queued=await edit('queued',2);
  const human=await call('POST',editPath,{...editInput,expectedRevision:3,requestId:'human'});
  const url=via==='expert'?`/api/tasks/project/agent-tasks/${agentTask.id}/control`:`/api/runs/${delegate.id}/cancel`;
  const res=await app.inject({method:'POST',url,payload:via==='expert'?{action:'cancel'}:{}});
  assert.equal(res.statusCode,200,res.body);
  assert.equal((await app.store.getRun(queued.run.id))?.status,'interrupted');
  assert.equal(await app.store.claimRun(queued.run.id),false);
  assert((await app.store.getRun(paid.run.id))?.cancelRequestedAt);
  assert.equal((await app.store.getRun(paid.run.id))?.status,'running');
  assert(await app.store.claimRun(human.run.id));
  await asset('paid-result','generated',paid.nodeId,11);
  await record(paid.run.id,paid.nodeId,'image.edit',{image:ref('one',7)},{images:[ref('paid-result',11)]});
  await app.store.finishRun(paid.run.id,'succeeded');
  const view=(await call('GET','/canvas-images')).images.find((v:any)=>v.id===slot);
  assert.equal(view.current.assetId,'one');assert(view.versions.some((v:any)=>v.assetId==='paid-result'&&v.candidate));
  assert.equal((await app.store.workspace('project')).agentTasks[0].status,'cancelled');
  assert.equal((await app.store.listRuns('project')).filter(r=>r.operation==='resume').length,0);
});

test('authoritative interrupted completion of a legacy recovery survives subsequent starts',async t=>{
  const {app,call}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const run=await call('POST','/runs',pay);await app.store.claimRun(run.id);
  await app.store.finishRun(run.id,'interrupted');
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    await db.exec("UPDATE media_workflow_run_events SET reason='startup_recovery' WHERE run_id=? AND status='interrupted'",[run.id]);
  });
  await app.startWorker();assert.equal((await app.store.getRun(run.id))?.status,'unknown');
  const res=await app.inject({method:'POST',url:`/internal/tasks/project/runs/${run.id}/completion`,headers,payload:{status:'interrupted'}});
  assert.equal(res.statusCode,200,res.body);
  const events=await app.store.listRunEvents(run.id);
  await app.store.interruptOrphans();await app.store.interruptOrphans();
  assert.equal((await app.store.getRun(run.id))?.status,'interrupted');
  assert.deepEqual(await app.store.listRunEvents(run.id),events);
  await call('POST','/runs',pay);
});

for(const via of ['callback','response'])test(`authoritative unknown via ${via} releases dispatch while retaining node uncertainty exactly once`,async t=>{
  const {app,call,record}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const run=await call('POST','/runs',pay);await app.store.claimRun(run.id);
  await record(run.id,'src','image.generate',{},{},'unknown');
  await app.startWorker();
  await call('POST','/runs',{...pay,nodeId:'grid'},409);
  const callback=()=>app.inject({method:'POST',url:`/internal/tasks/project/runs/${run.id}/completion`,headers,payload:{status:'unknown',message:'provider pending'}});
  const originalResponse=()=>app.store.finishRun(run.id,'unknown','provider pending');
  if(via==='callback')assert.equal((await callback()).statusCode,200);else await originalResponse();
  const receipt=await app.store.listRunEvents(run.id);
  assert.equal(receipt.filter(e=>e.reason==='agent_completion'&&e.status==='unknown').length,1);
  assert.equal((await app.store.getRun(run.id))?.error,'provider pending');
  await originalResponse();assert.equal((await callback()).statusCode,200);
  await app.store.interruptOrphans();assert.deepEqual(await app.store.listRunEvents(run.id),receipt);
  assert.equal((await app.store.listNodeRuns('project')).find(n=>n.runId===run.id)?.status,'unknown');
  assert.equal((await app.inject({method:'DELETE',url:'/api/tasks/project'})).statusCode,409);
  const other=await call('POST','/runs',{...pay,nodeId:'grid'});
  assert(await app.store.claimRun(other.id));
});

test('expert stop delivers cancellation to a surviving child after API recovery',async t=>{
  const {app,databasePath,files}=await canvasFixture(t);
  const {run:chat}=await app.store.admitChat('project',{message:'Edit',requestId:'goal'});
  await app.store.claimRun(chat.id);
  const {run:expert,agentTask}=await app.store.delegate('project',{parentRunId:chat.id,requestId:'expert',role:'reviewer',title:'Edit',instructions:'Edit'});
  await app.store.claimRun(expert.id);
  const res=await app.inject({method:'POST',url:'/internal/tasks/project'+editPath,headers,payload:{
    ...editInput,parentRunId:expert.id,requestId:'running',expectedRevision:1}});
  assert.equal(res.statusCode,200,res.body);
  const child=res.json().run;await app.store.claimRun(child.id);await app.close();
  const reopened=await createApp({databasePath,fileStore:files,internalToken:headers['x-internal-token'],workerEnabled:false,agentUrl:'http://agent.fixture'});
  const paths:string[]=[];
  mockAgentHttp(t,async url=>{paths.push(url.pathname);return Response.json({accepted:true});});
  try{
    await reopened.startWorker();
    assert.equal((await reopened.store.getRun(child.id))?.status,'unknown');
    const stopped=await reopened.inject({method:'POST',url:`/api/tasks/project/agent-tasks/${agentTask.id}/control`,payload:{action:'cancel'}});
    assert.equal(stopped.statusCode,200,stopped.body);
    assert.deepEqual(paths,[`/v1/runs/${child.id}/cancel`]);
    assert((await reopened.store.getRun(child.id))?.cancelRequestedAt);
  }finally{await reopened.close();}
});

test('a final unknown and a partial success cannot identify the unresolved node, but its own late ledger can',async t=>{
  const {app,call,record}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const run=await call('POST','/runs',{operation:'execute',scope:'all'});await app.store.claimRun(run.id);
  await record(run.id,'final','output',{},{value:'partial'});
  await app.startWorker();
  const response=await app.inject({method:'POST',url:`/internal/tasks/project/runs/${run.id}/completion`,headers,payload:{status:'unknown'}});
  assert.equal(response.statusCode,200,response.body);
  await call('POST','/runs',pay,409);
  const pending=await record(run.id,'src','image.generate',{},{},'unknown');
  await call('POST','/runs',{...pay,nodeId:'grid'});
  await app.store.upsertNodeRun({...pending,status:'failed'});
  await app.store.interruptOrphans();
  await call('POST','/runs',{...pay,nodeId:'grid'});
  assert.equal((await app.store.getRun(run.id))?.status,'unknown');
});

for(const first of ['public','agent'])test(`identical uncertain ${first} edit cannot be recreated under a fresh request or candidate ID`,async t=>{
  const {app,call,ref,record}=await canvasFixture(t);
  await app.store.claimRun('initial');await app.store.finishRun('initial','succeeded');
  const {run:parent}=await app.store.admitChat('project',{message:'Edit the source',requestId:'chat'});
  await app.store.claimRun(parent.id);
  const send=(internal:boolean,payload:Record<string,unknown>)=>app.inject({method:'POST',
    url:(internal?'/internal':'/api')+'/tasks/project'+editPath,headers:internal?headers:{},
    payload:{...payload,...(internal?{parentRunId:parent.id}:{})}});
  const originalInput={...editInput,requestId:'original',expectedRevision:1};
  const response=await send(first==='agent',originalInput);assert.equal(response.statusCode,200,response.body);
  const original=response.json(),id=original.run.id;assert(await app.store.claimRun(id));
  await record(id,original.nodeId,'image.edit',{image:ref('one',7),prompt:editInput.prompt},{},'unknown');
  if(first==='public')await app.startWorker();
  const complete=await app.inject({method:'POST',url:`/internal/tasks/project/runs/${id}/completion`,headers,payload:{status:'unknown'}});
  assert.equal(complete.statusCode,200,complete.body);
  const {run:nextChat}=await app.store.admitChat('project',{message:'Retry the same edit',requestId:'retry-chat'});
  await app.store.claimRun(nextChat.id);
  const prior=await app.store.projectSnapshot('project');
  const fresh=await app.inject({method:'POST',url:(first==='public'?'/internal':'/api')+'/tasks/project'+editPath,
    headers:first==='public'?headers:{},payload:{...editInput,size:'1728x2304',requestId:'new-tool-id',expectedRevision:prior.task.revision,
      ...(first==='public'?{parentRunId:nextChat.id}:{})}});
  assert.equal(fresh.statusCode,409,fresh.body);
  assert.equal(fresh.json().error.code,'EDIT_UNRESOLVED');
  assert.deepEqual(await app.store.projectSnapshot('project'),prior,'rejection must roll back the new candidate, revision, run and assets');
  assert.deepEqual((await send(first==='agent',originalInput)).json(),original,'same command still has its original receipt');
  assert.equal((await call('GET','/canvas-images')).images.find((v:any)=>v.id===slot).current.assetId,'one');
});

test('already queued legacy-equivalent candidate cannot be claimed after the original edit becomes uncertain',async t=>{
  const {app,call,record,ref}=await canvasFixture(t);
  const first=await call('POST',editPath,{...editInput,requestId:'first',expectedRevision:0});
  const second=await call('POST',editPath,{...editInput,prompt:'Other edit',requestId:'second',expectedRevision:1});
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    // Pre-upgrade run without action metadata. Its frozen candidate is equivalent,
    // although the current canvas shows another prompt for that node.
    const saved=JSON.parse((await db.one('SELECT input_snapshot FROM media_workflow_runs WHERE id=?',[second.run.id]))!.input_snapshot);
    delete saved.run.canvasAction;
    saved.task.graph.nodes.find((n:any)=>n.id===second.nodeId).data.inputsValues.prompt.content=editInput.prompt;
    await db.exec("UPDATE media_workflow_runs SET body=json_remove(body,'$.canvasAction'),input_snapshot=? WHERE id=?",[JSON.stringify(saved),second.run.id]);
  });
  assert(await app.store.claimRun(first.run.id));
  await record(first.run.id,first.nodeId,'image.edit',{image:ref('one',7),prompt:editInput.prompt},{},'unknown');
  await app.store.finishRun(first.run.id,'unknown');
  assert.equal(await app.store.claimRun(second.run.id),false);
  assert.equal((await app.store.getRun(second.run.id))?.status,'interrupted');
  assert.equal((await app.store.getRun(first.run.id))?.status,'unknown');
  assert.equal((await app.store.listNodeRuns('project')).filter(n=>n.runId===second.run.id).length,0);
});

for(const settled of ['succeeded','failed'] as const)test(`legacy cancelled candidate protects its outstanding node and admits a fresh request after ${settled}`,async t=>{
  const {app,call,record,ref}=await canvasFixture(t);
  const first=await call('POST',editPath,{...editInput,requestId:'old-candidate',expectedRevision:0});
  await app.store.claimRun(first.run.id);
  const pending=await record(first.run.id,first.nodeId,'image.edit',{image:ref('one',7),prompt:editInput.prompt},{},'running');
  await app.store.requestCancel(first.run.id);await app.store.finishRun(first.run.id,'interrupted');
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    await db.exec("UPDATE media_workflow_runs SET body=json_remove(body,'$.canvasAction'),input_snapshot=json_remove(input_snapshot,'$.run.canvasAction') WHERE id=?",[first.run.id]);
  });
  await call('POST',editPath,{...editInput,requestId:'too-early',expectedRevision:1},409);
  await app.store.upsertNodeRun({...pending,status:settled});
  const next=await call('POST',editPath,{...editInput,requestId:'after-settlement',expectedRevision:1});
  assert.notEqual(next.run.id,first.run.id);assert(await app.store.claimRun(next.run.id));
});

test('uncertain edit compares only its exact slot, pinned base, prompt and effective settings',async t=>{
  const {app,call,record,ref,select}=await canvasFixture(t);
  await select('replacement');
  const secondSlot='/canvas-images/'+encodeURIComponent(JSON.stringify(['src','images',1]));
  await call('POST',secondSlot+'/select',{requestId:'share-image',expectedRevision:1,assetId:'one',expectedCurrentAssetId:'two'});
  const first=await call('POST',editPath,{...editInput,expectedRevision:2,requestId:'first'});
  await app.store.claimRun(first.run.id);
  await record(first.run.id,first.nodeId,'image.edit',{image:ref('one',7),prompt:editInput.prompt},{},'unknown');
  await app.store.finishRun(first.run.id,'unknown');
  for(const [path,overrides] of [[editPath,{baseAssetId:'replacement'}],[editPath,{prompt:'Change the background to green'}],
    [editPath,{size:'2K'}],[secondSlot+'/edit',{}]] as const){
    const expectedRevision=(await app.store.getTask('project'))!.revision;
    const variant=await call('POST',path,{...editInput,...overrides,expectedRevision,requestId:'variant-'+expectedRevision});
    assert(await app.store.claimRun(variant.run.id));
  }
});

test('the frozen slot version and resolved edit settings distinguish legacy candidate attempts',async t=>{
  const {app,call,record,ref}=await canvasFixture(t);
  const first=await call('POST',editPath,{...editInput,expectedRevision:0,requestId:'first'});
  await app.store.claimRun(first.run.id);
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    const saved=JSON.parse((await db.one('SELECT input_snapshot FROM media_workflow_runs WHERE id=?',[first.run.id]))!.input_snapshot);
    const candidate=saved.task.graph.nodes.find((n:any)=>n.id===first.nodeId);
    candidate.data.inputsValues.image={type:'ref',content:['src','images','0']};
    candidate.data.inputsValues.prompt={type:'template',content:'{{src.editInstruction}}'};
    candidate.data.config.size='{{src.editSize}}';
    saved.reuseOutputs={src:{images:[ref('one',6)],editInstruction:editInput.prompt,editSize:'2K'}};
    await db.exec('UPDATE media_workflow_runs SET input_snapshot=? WHERE id=?',[JSON.stringify(saved),first.run.id]);
  });
  // This pre-upgrade row has sparse inputs. The original run pinned v6, even
  // though the same asset ID in the fixture's current graph carries v7.
  await record(first.run.id,first.nodeId,'image.edit',{},{},'unknown');
  await app.store.finishRun(first.run.id,'unknown');
  const v7=await call('POST',editPath,{...editInput,size:'2K',requestId:'new-version',expectedRevision:1});
  assert(await app.store.claimRun(v7.run.id));
  await app.store.finishRun(v7.run.id,'failed');
  await app.store.workspaceEdit('project',async(_w,_t,db)=>{
    await db.exec("UPDATE media_workflow_runs SET input_snapshot=json_set(input_snapshot,'$.reuseOutputs.src.images[0].version',7) WHERE id=?",[first.run.id]);
  });
  await call('POST',editPath,{...editInput,size:'2K',requestId:'same-version',expectedRevision:2},409);
  const different=await call('POST',editPath,{...editInput,size:'3K',requestId:'new-size',expectedRevision:2});
  assert(await app.store.claimRun(different.run.id));
});
