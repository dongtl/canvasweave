import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createApp} from '../src/app.js';
import {Store} from '../src/store.js';
import type {Asset} from '../src/contracts.js';

async function setup(t:test.TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'conversation-loop-'));
  const app=await createApp({databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false,internalToken:'loop'});
  t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'持续完成当前目标'}})).json();
  const post=(path:string,payload:unknown)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/${path}`,headers:{'x-internal-token':'loop'},payload});
  const chat=(payload:unknown)=>app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload});
  const graph=async(operations:unknown[])=>app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:(await app.store.getTask(task.id))!.revision,operations}});
  const node={id:'text',type:'text.template',definitionVersion:1,position:{x:0,y:0},data:{label:'整理要求',config:{template:'initial'}}};
  return {app,task,post,chat,graph,node,dir};
}

test('chat retries share one durable admission, including after quoted nodes were deleted',async t=>{
  const {app,task,chat,graph,node,dir}=await setup(t);
  await graph([{type:'add_node',node}]);
  const input={message:'修改这个步骤',nodeIds:['text'],requestId:'same-send'};
  const [a,b]=await Promise.all([chat(input),chat(input)]);
  assert.equal(a.statusCode,200,a.body);assert.equal(b.statusCode,200,b.body);
  assert.equal(a.json().run.id,b.json().run.id);
  assert.equal((await app.store.getTask(task.id))!.messages.length,1);
  assert.equal((await app.store.listRuns(task.id)).length,1);
  const events=(await app.store.workspace(task.id)).events;
  assert.equal(events.filter(event=>event.type==='user.message').length,1);
  assert.equal(events.filter(event=>event.type==='message.accepted').length,1);
  assert.equal(new Set(events.map(event=>event.sequence)).size,events.length);
  await graph([{type:'remove_node',id:'text'}]);
  assert.equal((await chat(input)).json().run.id,a.json().run.id);
  assert.equal((await chat({...input,message:'另一项工作'})).statusCode,409);
  await app.close();
  const reopened=await Store.open({databasePath:join(dir,'db.sqlite')});
  try {assert.equal((await reopened.admitChat(task.id,input)).run.id,a.json().run.id);}finally{await reopened.close();}
});

test('chat pins an actual asset version, rejects mismatched and foreign references',async t=>{
  const {app,task,chat,graph,node}=await setup(t);
  await graph([{type:'add_node',node}]);
  const base:Asset={id:'v1',taskId:task.id,nodeId:'text',kind:'generated',filename:'first.png',mimeType:'image/png',url:'/api/assets/v1/file',metadata:{},version:1,createdAt:new Date().toISOString()};
  await app.store.insertAsset(base);await app.store.insertAsset({...base,id:'v2',version:2});
  const accepted=await chat({requestId:'pin-v1',message:'只修改这张',contextRefs:[{assetId:'v1',version:1}]});
  assert.equal(accepted.statusCode,200,accepted.body);
  assert.deepEqual(accepted.json().run.contextRefs,[{assetId:'v1',version:1,mimeType:'image/png'}]);
  const snapshot=await app.store.getSnapshot(accepted.json().run.id);
  assert.equal(snapshot!.run.contextRefs![0].assetId,'v1');
  assert.equal((await app.store.getTask(task.id))!.messages[0].contextRefs![0].version,1);
  assert.equal((await chat({message:'wrong',contextRefs:[{assetId:'v1',version:2}]})).statusCode,409);
  const other=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'其他项目'}})).json();
  const foreign=await app.inject({method:'POST',url:`/api/tasks/${other.id}/chat`,payload:{message:'wrong',contextRefs:[{assetId:'v1',version:1}]}});
  assert.equal(foreign.statusCode,400);
});

test('plan progress follows admitted runs, manual input changes invalidate old completion',async t=>{
  const {app,task,post,chat,graph,node}=await setup(t);
  await graph([{type:'add_node',node}]);
  const parent=(await chat({message:'完成步骤',requestId:'start'})).json().run;
  await app.store.claimRun(parent.id);
  assert.equal((await post('goal',{parentRunId:parent.id,plan:[{id:'prepare',title:'整理要求',nodeIds:['text']}]})).statusCode,200);
  const admission={requestId:'execution',parentRunId:parent.id,scope:'node',nodeId:'text',expectedRevision:2,planStepId:'prepare'};
  const queued=await post('runs',admission);assert.equal(queued.statusCode,200,queued.body);
  const execution=queued.json().run;assert.equal(execution.planStepId,'prepare');
  assert.equal((await post('runs',admission)).json().run.id,execution.id);
  let workspace=await app.store.workspace(task.id);
  assert.equal(workspace.goal!.status,'waiting_run');
  assert.equal((workspace.goal!.plan[0] as any).status,'running');
  assert.equal((await post('goal',{parentRunId:parent.id,status:'completed'})).statusCode,409);
  await app.store.claimRun(execution.id);await app.store.finishRun(execution.id,'succeeded');
  workspace=await app.store.workspace(task.id);
  assert.equal((workspace.goal!.plan[0] as any).status,'succeeded');
  assert.equal((await app.store.listRuns(task.id)).filter(run=>run.operation==='resume').length,1);
  await graph([{type:'update_node',id:'text',data:{config:{template:'changed by human'}}}]);
  workspace=await app.store.workspace(task.id);
  assert.equal((workspace.goal!.plan[0] as any).status,'needs_adjustment');
  assert.equal((await post('goal',{parentRunId:parent.id,status:'completed'})).statusCode,409);
  assert.equal((await post('goal',{parentRunId:parent.id,plan:[],status:'completed'})).statusCode,409,'Plan text cannot erase execution evidence');
});

test('downstream execution progress becomes stale when an executed descendant changes',async t=>{
  const {app,task,chat,graph,node,post}=await setup(t);
  await graph([{type:'add_node',node},{type:'add_node',node:{...node,id:'descendant',data:{...node.data,label:'后续步骤'}}},
    {type:'set_edges',edges:[{sourceNodeID:'text',targetNodeID:'descendant'}]}]);
  const parent=(await chat({message:'完成整个分支'})).json().run;
  await app.store.claimRun(parent.id);
  const admission=await post('runs',{requestId:'branch',parentRunId:parent.id,scope:'downstream',nodeId:'text',expectedRevision:2});
  assert.equal(admission.statusCode,200,admission.body);
  const run=admission.json().run;
  await app.store.claimRun(run.id);await app.store.finishRun(run.id,'succeeded');
  const completed=(await app.store.workspace(task.id)).goal!.plan[0] as any;
  assert.deepEqual(completed.nodeIds,['text','descendant']);
  assert.equal(completed.status,'succeeded');
  await graph([{type:'update_node',id:'descendant',data:{config:{template:'new downstream input'}}}]);
  assert.equal(((await app.store.workspace(task.id)).goal!.plan[0] as any).status,'needs_adjustment');
  assert.equal((await post('goal',{parentRunId:parent.id,status:'completed'})).statusCode,409);
});

test('manual canvas execution joins its active goal and wakes the coordinator once',async t=>{
  const {app,task,chat,graph,node}=await setup(t);
  await graph([{type:'add_node',node}]);
  const parent=(await chat({message:'搭好画布并继续'})).json().run;
  await app.store.claimRun(parent.id);await app.store.finishRun(parent.id,'succeeded');
  const queued=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:'text'}});
  const run=queued.json();assert.equal(run.goalId,parent.goalId);assert.equal(run.parentRunId,parent.id);assert(run.planStepId);
  await app.store.claimRun(run.id);await app.store.finishRun(run.id,'succeeded');
  assert.equal((await app.store.listRuns(task.id)).filter(run=>run.operation==='resume').length,1);
});

test('waiting questions survive restart and one answer resumes the same goal exactly once',async t=>{
  const {app,task,post,chat,dir}=await setup(t);
  const parent=(await chat({message:'按我的选择继续',requestId:'question-start'})).json().run;
  await app.store.claimRun(parent.id);
  const payload={id:'question-1',parentRunId:parent.id,text:'需要哪种比例？',options:['横版','方形'],nodeIds:[]};
  const question=await post('questions',payload);assert.equal(question.statusCode,200,question.body);
  assert.deepEqual((await post('questions',payload)).json(),question.json());
  assert.equal((await app.store.workspace(task.id)).goal!.status,'waiting_user');
  await app.store.finishRun(parent.id,'succeeded');await app.close();
  const reopened=await Store.open({databasePath:join(dir,'db.sqlite')});
  try {
    assert.equal((await reopened.workspace(task.id)).goal!.questions![0].status,'open');
    const input={message:'横版',requestId:'answer-1',replyTo:'question-1'};
    const answer=await reopened.admitChat(task.id,input);
    assert.equal(answer.run.goalId,parent.goalId);
    assert.equal((await reopened.admitChat(task.id,input)).run.id,answer.run.id);
    const workspace=await reopened.workspace(task.id);
    assert.equal(workspace.goal!.questions![0].answer,'横版');
    assert.equal(workspace.goal!.status,'active');
    assert.equal(workspace.events.filter(event=>event.type==='question.answered').length,1);
    await assert.rejects(reopened.admitChat(task.id,{...input,requestId:'answer-2'}),/已处理/);
  } finally {await reopened.close();}
});

test('tool activity links call and execution identities, rejects another turn execution',async t=>{
  const {app,task,post,chat,graph,node}=await setup(t);
  await graph([{type:'add_node',node}]);
  const first=(await chat({message:'run'})).json().run;
  const execution=(await post('runs',{requestId:'linked',parentRunId:first.id,scope:'node',nodeId:'text',expectedRevision:2})).json().run;
  const second=(await chat({message:'other'})).json().run;
  const event={id:'tool-result',type:'tool.completed',toolName:'run_nodes',toolCallId:'call-a',relatedRunId:execution.id};
  const good=await post(`runs/${first.id}/events`,event);
  assert.equal(good.statusCode,200,good.body);assert.equal(good.json().toolCallId,'call-a');assert.equal(good.json().relatedRunId,execution.id);
  assert.equal((await post(`runs/${second.id}/events`,{...event,id:'wrong-turn'})).statusCode,400);
});
