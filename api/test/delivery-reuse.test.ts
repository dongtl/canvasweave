import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createApp} from '../src/app.js';
import type {ActivityDetail, AssetRef, ChatRequest, DeliveryReviewMode, DeliverySession, Run, Task} from '../src/contracts.js';
import {LocalFileStore} from '../src/files.js';

const time='2026-12-03T00:00:00Z';
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP8//8/AwMDEwMYAAAkBgMBXaJOiAAAAABJRU5ErkJggg==','base64');
const items=['first','second','third'];

async function setup(t:test.TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'protected-delivery-'));
  const files=new LocalFileStore(join(dir,'files'));
  const app=await createApp({databasePath:join(dir,'db'),fileStore:files,workerEnabled:false,internalToken:'local'});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Produce three separate images'}})).json<Task>();
  const publicPath=`/api/tasks/${task.id}`;
  const post=(path:string,payload:object)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/${path}`,headers:{'x-internal-token':'local'},payload});
  const chat=(payload:ChatRequest)=>app.inject({method:'POST',url:`${publicPath}/chat`,payload});
  const claim=async(response:Awaited<ReturnType<typeof chat>>)=>{
    assert.equal(response.statusCode,200,response.body);
    const {run}=response.json<{run:Run}>();
    assert(await app.store.claimRun(run.id));
    return run;
  };
  const owner=await claim(await chat({message:'Produce three separate images'}));
  const current=(await app.store.getTask(task.id))!;
  const edit=await app.inject({method:'PATCH',url:`${publicPath}/graph`,payload:{expectedRevision:current.revision,
    operations:items.map(id=>({type:'add_node',node:{id,type:'image.generate',position:{x:0,y:0},data:{label:id,inputsValues:{prompt:{type:'constant',content:id}}}}}))}});
  assert.equal(edit.statusCode,200,edit.body);
  const acceptance={schemaVersion:1,revision:1,sourceMessageIds:[current.messages[0].id],
    items:items.map(id=>({id,description:id,role:'final',mediaType:'image',expectedCount:1,production:'independent',checks:[{id:'visual',kind:'visual',scope:'output',description:'Image has visible pixels'}]})),
    bindings:items.map(id=>({itemId:id,nodeId:id,output:'images'}))};
  const planned=await post('goal',{parentRunId:owner.id,acceptance});
  assert.equal(planned.statusCode,200,planned.body);

  const execution=await app.inject({method:'POST',url:`${publicPath}/runs`,payload:{operation:'execute',scope:'all'}});
  assert.equal(execution.statusCode,200,execution.body);
  const executionId=execution.json<Run>().id;
  assert(await app.store.claimRun(executionId));
  const writeImage=async(assetId:string,version:number,nodeId?:string)=>{
    await files.save(assetId,image);
    await app.store.insertAsset({id:assetId,taskId:task.id,kind:nodeId?'generated':'source',nodeId,
      filename:assetId+'.png',mimeType:'image/png',version,url:`/api/assets/${assetId}/file`,
      metadata:{storage:files.location(assetId,image)},createdAt:time});
    return {assetId,version};
  };
  const produce=async(nodeId:string,version:number)=>{
    const output=await writeImage(`${nodeId}-${version}`,version,nodeId);
    await app.store.upsertNodeRun({id:`record-${output.assetId}`,runId:executionId,taskId:task.id,nodeId,nodeType:'image.generate',definitionVersion:1,
      status:'succeeded',inputs:{prompt:nodeId},outputs:{images:[output]},startedAt:`2026-12-03T00:00:0${version}Z`});
    return output;
  };
  for(const id of items) await produce(id,1);
  const unrelated=await writeImage('unrelated-picture',1);
  await app.store.finishRun(executionId,'succeeded');

  const started=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(started.statusCode,200,started.body);
  const {session:source}=started.json<{session:DeliverySession}>();
  assert.equal(source.batches.length,3);
  async function judge(session:DeliverySession,run:Run,index:number,checks?:string[]) {
    const batch=session.batches[index];
    const path=`delivery/sessions/${session.id}`;
    const base={parentRunId:run.id,batchId:batch.id};
    for(const identity of batch.images) {
      const viewed=await app.inject({method:'GET',url:`/api/assets/${identity.assetId}/file`});
      assert.equal(viewed.statusCode,200,viewed.body);
      assert.deepEqual(viewed.rawPayload,image);
      assert.equal(createHash('sha256').update(viewed.rawPayload).digest('hex'),identity.sourceHash);
    }
    const observation=await post(path+'/observations',{...base,images:batch.images});
    assert.equal(observation.statusCode,200,observation.body);
    const saved=await post(path+'/reviews',{...base,results:batch.assignments.filter(({checkId})=>!checks||checks.includes(checkId)).map(({itemId,checkId})=>({
      itemId,checkId,verdict:'passed',findings:['Inspected the stored fixture image']
    }))});
    assert.equal(saved.statusCode,200,saved.body);
    return saved.json<{session:DeliverySession}>().session;
  }
  await judge(source,owner,0);
  await judge(source,owner,1);
  // Leave the last batch untouched, so the real API closes a partial review.
  const finish=async(run:Run)=>{
    await app.store.finishRun(run.id,'succeeded');
    while(true) {
      const queued=await app.store.nextQueued('chat');
      if(!queued) break;
      assert.equal(queued.operation,'resume');
      assert(await app.store.claimRun(queued.id));
      await app.store.finishRun(queued.id,'succeeded');
    }
  };
  await finish(owner);
  const stop=async(run:Run)=>await app.store.stopGoal(task.id,run.goalId);
  const request=async(past:Run,mode:DeliveryReviewMode='missing_only')=>{
    const response=await app.inject({method:'GET',url:`${publicPath}/activities/goal:${past.goalId}`});
    assert.equal(response.statusCode,200,response.body);
    const detail=response.json<ActivityDetail>();
    assert(detail.review?.available);
    const contextRefs:AssetRef[]=detail.review.outputs.map(({assetId,version})=>({assetId,...(typeof version==='number'?{version}:{})}));
    return {message:'Review the existing results',contextRefs,
      ...(detail.canContinue?{continuedFromGoalId:past.goalId}:{expectedGoalId:past.goalId}),
      reviewRequest:{goalId:past.goalId!,scopeHash:detail.review.scopeHash,mode}};
  };
  const start=async(run:Run,reviewMode:DeliveryReviewMode='missing_only')=>{
    const response=await post('delivery/sessions',{parentRunId:run.id,requestKind:'user_review',reviewMode});
    assert.equal(response.statusCode,200,response.body);
    return response.json<{session:DeliverySession}>().session;
  };
  return {app,task,owner,source,unrelated,chat,claim,finish,stop,request,start,judge,produce};
}

for(const linked of [false,true]) test(`protected missing-only review preserves exact output evidence on a ${linked?'linked':'current'} goal`,async t=>{
  const f=await setup(t);
  if(linked) await f.stop(f.owner);
  const request=await f.request(f.owner);
  assert.deepEqual(request.contextRefs.map(({assetId,version})=>[assetId,version]),[['first-1',1],['second-1',1],['third-1',1]]);
  const reviewer=await f.claim(await f.chat(request));
  assert.equal(reviewer.goalId===f.owner.goalId,!linked);
  assert.equal(reviewer.deliveryReview?.sourceGoalId,f.owner.goalId);
  const session=await f.start(reviewer);
  const [first,second,third]=f.source.batches;
  const origin=(batchId:string)=>({sessionId:f.source.id,batchId});
  assert.deepEqual(session.observations,[{batchId:second.id,images:second.images,reusedFrom:origin(second.id)}]);
  assert.deepEqual(session.reviews,[{batchId:second.id,reusedFrom:origin(second.id),results:[
    {itemId:'second',checkId:'visual',verdict:'passed',findings:['Inspected the stored fixture image'],reusedFrom:origin(second.id)}
  ]}]);
  assert.deepEqual(session.reusedResults,[{batchId:first.id,results:[
    {itemId:'first',checkId:'visual',verdict:'passed',findings:['Inspected the stored fixture image'],reusedFrom:origin(first.id)}
  ]}]);
  assert.notEqual(session.requirementsHash,f.source.requirementsHash);
  assert.equal((await f.app.store.deliveryReport(f.task.id)).items[2].checks[0].verdict,'not_checked');

  await f.judge(session,reviewer,0,['requirement_coverage']);
  const finished=await f.judge(session,reviewer,2);
  assert.equal(finished.reviews.find(row=>row.batchId===first.id)?.results.find(row=>row.checkId==='requirement_coverage')?.reusedFrom,undefined);
  assert.equal(finished.reviews.find(row=>row.batchId===third.id)?.results[0].reusedFrom,undefined);
  assert.equal(finished.status,'ready');
});

for(const kind of ['extra asset','missing pin','ordinary chat','new requirements','new output','full mode'] as const) {
  test(`delivery review starts without copied results for ${kind}`,async t=>{
    const f=await setup(t);
    if(kind==='new requirements') await f.finish(await f.claim(await f.chat({message:'Make each subject a different colour'})));
    if(kind==='new output') await f.produce('first',2);
    const mode=kind==='full mode'?'full':'missing_only';
    const request=await f.request(f.owner,mode);
    if(kind==='extra asset') request.contextRefs.push(f.unrelated);
    if(kind==='missing pin') request.contextRefs.pop();
    const reviewer=await f.claim(await f.chat(kind==='ordinary chat'?{message:request.message,contextRefs:request.contextRefs}:request));
    const session=await f.start(reviewer,mode);
    assert.deepEqual(session.observations,[]);
    assert.deepEqual(session.reviews,[]);
    assert.equal(session.reusedResults,undefined);
  });
}

test('review admission rejects an unrelated goal or stale asset version',async t=>{
  const f=await setup(t);
  const request=await f.request(f.owner);
  const wrongGoal=await f.chat({...request,reviewRequest:{...request.reviewRequest,goalId:'unrelated-goal'}});
  assert.equal(wrongGoal.statusCode,409,wrongGoal.body);
  const staleVersion=await f.chat({...request,contextRefs:request.contextRefs.map((ref,index)=>index===0?{...ref,version:2}:ref)});
  assert.equal(staleVersion.statusCode,409,staleVersion.body);
  assert.equal(staleVersion.json().error.code,'ASSET_VERSION_CONFLICT');
});

for(const change of ['scope','batch','unsettled session'] as const) {
  test(`matching protected pins cannot copy an ineligible source with changed ${change}`,async t=>{
    const f=await setup(t);
    await f.stop(f.owner);
    const request=await f.request(f.owner);
    // Model a historical row that no longer matches its admitted scope in the isolated database.
    await f.app.store.workspaceEdit(f.task.id,async workspace=>{
      const source=workspace.deliverySessions!.find(session=>session.id===f.source.id)!;
      if(change==='scope') source.scopeHash='different-scope';
      if(change==='batch') source.batches[1].assignments[0].description='Different visual question';
      if(change==='unsettled session') source.status='reviewing';
    });
    const reviewer=await f.claim(await f.chat(request));
    const session=await f.start(reviewer);
    assert.deepEqual(session.observations,[]);
    assert.deepEqual(session.reviews,[]);
    assert.equal(session.reusedResults,undefined);
  });
}

for(const origin of ['intact','missing observation','unrelated goal'] as const) {
  test(`a second linked review checks the originating evidence when it is ${origin}`,async t=>{
    const f=await setup(t);
    await f.stop(f.owner);
    const first=await f.claim(await f.chat(await f.request(f.owner)));
    const carried=await f.start(first);
    assert.equal(carried.reviews[0]?.reusedFrom?.sessionId,f.source.id);
    assert.equal(carried.reusedResults?.[0]?.results[0].reusedFrom?.sessionId,f.source.id);
    await f.finish(first);
    await f.stop(first);
    const request=await f.request(first);
    if(origin!=='intact') {
      const unrelated=await f.claim(await f.chat({message:'Discuss an independent topic'}));
      await f.finish(unrelated);
      await f.stop(unrelated);
      await f.app.store.workspaceEdit(f.task.id,async workspace=>{
        const source=workspace.deliverySessions!.find(session=>session.id===f.source.id)!;
        if(origin==='missing observation') source.observations=source.observations.filter(row=>row.batchId!==f.source.batches[1].id);
        else source.goalId=unrelated.goalId!;
      });
    }
    const next=await f.claim(await f.chat(request));
    const session=await f.start(next);
    assert.equal(next.deliveryReview?.sourceGoalId,first.goalId);
    if(origin==='intact') {
      assert.deepEqual(session.observations,carried.observations);
      assert.deepEqual(session.reviews,carried.reviews);
      assert.deepEqual(session.reusedResults,carried.reusedResults);
    } else {
      assert.deepEqual(session.observations,[]);
      assert.deepEqual(session.reviews,[]);
      assert.deepEqual(session.reusedResults,origin==='missing observation'?carried.reusedResults:undefined);
    }
  });
}
