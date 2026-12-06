import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import type {AcceptanceCheck,AcceptanceContract,AcceptanceItem,AssetRef,DeliveryReport,GraphOperation} from '../src/contracts.js';
import {SQLiteDb} from '../src/database.js';
import {readWorkspace,writeWorkspace} from '../src/workspace.js';

const count:AcceptanceCheck={id:'count',description:'Produce one image',kind:'structural',rule:'count'};
const coverage:AcceptanceCheck={id:'coverage',description:'Cover the declared source images',kind:'structural',rule:'reference_coverage'};

async function setup(t:test.TestContext, withReference=false) {
  const directory=await mkdtemp(join(tmpdir(),'coverage-contract-'));
  const databasePath=join(directory,'db');
  const app=await createApp({databasePath,storagePath:join(directory,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Make an image'}})).json();
  const chat=await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'Make an image'}});
  assert.equal(chat.statusCode,200,chat.body);
  const owner=chat.json().run;
  assert(await app.store.claimRun(owner.id));
  const message=(await app.store.getTask(task.id))!.messages.find(message=>message.role==='user'&&message.runId===owner.id)!;
  const headers={'x-internal-token':'local'};
  const url=`/internal/tasks/${task.id}`;
  const nodeIds=withReference?['source','result']:['result'];
  const operations:GraphOperation[]=nodeIds.map(id=>({type:'add_node',node:{id,type:'image.generate',position:{x:0,y:0},
    data:{label:id,inputsValues:{prompt:{type:'constant',content:id}}}}}));
  if(withReference) operations.push({type:'bind_input',id:'result',inputName:'references',
    value:{type:'ref',content:['source','images']}});
  const graph=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{
    expectedRevision:(await app.store.getTask(task.id))!.revision,operations}});
  assert.equal(graph.statusCode,200,graph.body);

  const items:AcceptanceItem[]=nodeIds.map(id=>({id,description:id,role:id==='result'?'final':'intermediate',
    mediaType:'image',expectedCount:1,production:'independent',checks:[count]}));
  const contract=(checks:AcceptanceCheck[],inputItemIds?:string[]):AcceptanceContract=>({
    schemaVersion:1,revision:1,sourceMessageIds:[message.id],
    items:items.map(item=>item.id==='result'?{...item,checks,...(inputItemIds===undefined?{}:{inputItemIds})}:item),
    bindings:nodeIds.map(id=>({itemId:id,nodeId:id,output:'images'}))
  });
  const save=(acceptance:AcceptanceContract)=>app.inject({method:'POST',url:`${url}/goal`,headers,
    payload:{parentRunId:owner.id,acceptance}});
  const report=async(goalId?:string)=>{
    const response=await app.inject({method:'GET',url:`${url}/delivery`,headers,query:goalId?{goalId}:undefined});
    assert.equal(response.statusCode,200,response.body);
    return response.json<DeliveryReport>();
  };
  const start=async(scope:{scope:'all'}|{scope:'node';nodeId:string},requestId:string)=>{
    const response=await app.inject({method:'POST',url:`${url}/runs`,headers,payload:{
      parentRunId:owner.id,expectedRevision:graph.json().revision,requestId,...scope}});
    assert.equal(response.statusCode,200,response.body);
    const run=response.json().run;
    assert(await app.store.claimRun(run.id));
    return run.id as string;
  };
  const produce=async(runId:string,nodeId:string,version=1,references?:AssetRef[])=>{
    const id=`asset-${nodeId}-${version}`;
    const nodeRunId=`record-${nodeId}-${version}`;
    const startedAt=`2026-12-01T00:00:0${version}.000Z`;
    const ref={assetId:id,version,mimeType:'image/png'};
    await app.store.insertAsset({id,taskId:task.id,kind:'generated',filename:`${nodeId}.png`,mimeType:ref.mimeType,
      url:`/api/assets/${id}/file`,nodeId,version,createdAt:startedAt,
      metadata:{nodeRunId,storage:{sha256:createHash('sha256').update(id).digest('hex')}}});
    await app.store.upsertNodeRun({id:nodeRunId,runId,taskId:task.id,nodeId,nodeType:'image.generate',definitionVersion:1,
      status:'succeeded',inputs:{prompt:nodeId,...(references?{references}:{})},outputs:{images:[ref]},startedAt,finishedAt:startedAt});
    return ref;
  };
  const seedLegacy=async(acceptance:AcceptanceContract)=>{
    const db=new SQLiteDb(databasePath);
    try {
      const workspace=await readWorkspace(db,task.id);
      assert(workspace.goal);
      workspace.goal.acceptance=acceptance;
      await writeWorkspace(db,task.id,workspace);
      return workspace.goal.id;
    } finally { await db.close(); }
  };
  return {app,task,contract,save,report,start,produce,seedLegacy};
}

for(const inputItemIds of [undefined,[]]) {
  test(`a new reference-coverage rule rejects an ${inputItemIds===undefined?'omitted':'empty'} source declaration`,async t=>{
    const {app,task,contract,save}=await setup(t);
    const response=await save(contract([coverage],inputItemIds));
    assert.equal(response.statusCode,400,response.body);
    assert.equal(response.json().error.code,'INVALID_ACCEPTANCE');
    assert.match(response.json().error.message,/inputItemIds/);
    assert.match(response.json().error.message,/移除/);
    assert.equal((await app.store.workspace(task.id)).goal?.acceptance,undefined);
  });
}

for(const withReference of [false,true]) {
  test(`a persisted coverage rule without a declared source is actionable ${withReference?'with':'without'} actual references`,async t=>{
    const {app,contract,save,report,start,produce,seedLegacy}=await setup(t,withReference);
    const saved=await save(contract([count]));
    assert.equal(saved.statusCode,200,saved.body);
    const execution=await start({scope:'all'},'legacy');
    const sources=withReference?[await produce(execution,'source')]:undefined;
    const output=await produce(execution,'result',1,sources);
    await app.store.finishRun(execution,'succeeded');
    const goalId=await seedLegacy(contract([count,coverage],withReference?[]:undefined));

    const state=await report(goalId);
    assert.equal(state.goalId,goalId);
    const item=state.items.find(item=>item.id==='result');
    assert.equal(item?.outputs[0]?.assetId,output.assetId);
    assert.equal(item?.checks.find(check=>check.id==='coverage')?.verdict,'failed');
    assert.equal(state.status,'needs_plan');
    const issue=state.issues.find(issue=>issue.itemId==='result'&&issue.code==='REFERENCE_COVERAGE_SOURCES_REQUIRED');
    assert.match(issue?.message??'',/inputItemIds/);
    assert.match(issue?.message??'',/移除/);
  });
}

test('reference-free text-to-image can execute with a separate structural check',async t=>{
  const {app,contract,save,report,start,produce}=await setup(t);
  const saved=await save(contract([count],[]));
  assert.equal(saved.statusCode,200,saved.body);
  const execution=await start({scope:'all'},'text-to-image');
  await produce(execution,'result');
  await app.store.finishRun(execution,'succeeded');
  const state=await report();
  assert.equal(state.status,'not_checked');
  assert.deepEqual(state.issues,[]);
  assert.equal(state.items[0]?.checks[0]?.verdict,'passed');
  assert.equal(state.batches[0]?.images.length,1);
});

test('declared coverage checks currently bound output identities',async t=>{
  const {app,contract,save,report,start,produce}=await setup(t,true);
  const saved=await save(contract([coverage],['source']));
  assert.equal(saved.statusCode,200,saved.body);
  const execution=await start({scope:'all'},'matched');
  const source=await produce(execution,'source');
  await produce(execution,'result',1,[source]);
  await app.store.finishRun(execution,'succeeded');
  const passed=await report();
  assert.equal(passed.items.find(item=>item.id==='result')?.checks[0]?.verdict,'passed');

  const replacement=await start({scope:'node',nodeId:'source'},'replacement');
  await produce(replacement,'source',2);
  await app.store.finishRun(replacement,'succeeded');
  const stale=await report();
  assert.equal(stale.items.find(item=>item.id==='result')?.checks[0]?.verdict,'failed');
  assert(stale.issues.some(issue=>issue.itemId==='result'&&issue.code==='REFERENCE_COVERAGE'));
});
