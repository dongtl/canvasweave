import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SQLiteDb} from '../src/database.js';
import {createApp} from '../src/app.js';
import {Store} from '../src/store.js';
import type {AssetRef,DeliveryBatch,DeliveryVerdict,GraphOperation,WorkflowNode} from '../src/contracts.js';

const sources=['rose','lily','iris','tulip','daisy'];
const image=(id:string):WorkflowNode=>({id,type:'image.generate',position:{x:0,y:0},data:{
  label:id,inputsValues:{prompt:{type:'constant',content:id}}
}});

async function setup(t:test.TestContext,{produce=true,partialSources=false,contract=true,extraImage=false,extraVisual=true}={}) {
  const dir=await mkdtemp(join(tmpdir(),'delivery-'));
  const config={databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false};
  const app=await createApp(config);
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'delivery'}})).json();
  const prefix=`/internal/tasks/${task.id}`;
  const auth={'x-internal-token':'local'};
  const request=(method:'GET'|'POST',path:string,payload?:unknown)=>app.inject({method,url:`${prefix}/${path}`,headers:auth,payload:payload as object});
  const post=(path:string,payload:unknown)=>request('POST',path,payload);
  const report=async(path='delivery')=>{
    const response=await request('GET',path);
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  };
  const chat=async(message:string,contextRefs?:AssetRef[],continuedFromGoalId?:string)=>{
    const response=await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message,contextRefs,...(continuedFromGoalId?{continuedFromGoalId}:{})}});
    assert.equal(response.statusCode,200,response.body);
    const run=response.json().run;
    assert(await app.store.claimRun(run.id));
    return run;
  };
  const raw='一共五张独立鲜花，每张只包含一种。再使用全部五张源图合成花束。';
  const owner=await chat(raw);
  const message=(await app.store.getTask(task.id))!.messages.find(message=>message.role==='user'&&message.runId===owner.id)!;
  const edit=async(operations:GraphOperation[])=>{
    const before=(await app.store.getTask(task.id))!;
    const response=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:before.revision,operations}});
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  };
  const nodes=[...sources,'bouquet',...(extraImage?['extra']:[])];
  const edited=await edit([
    ...nodes.map(id=>({type:'add_node' as const,node:image(id)})),
    {type:'bind_input',id:'bouquet',inputName:'references',value:{type:'collection',
      content:sources.map(id=>({type:'ref',content:[id,'images','0']}))}}
  ]);
  const acceptance={
    schemaVersion:1,revision:1,sourceMessageIds:[message.id],
    items:nodes.map(id=>({id,description:id,role:id==='bouquet'?'final':'intermediate',mediaType:'image',expectedCount:1,
      production:'independent',...(id==='bouquet'?{inputItemIds:sources}:{}),checks:[
        ...(id!=='extra'||extraVisual?[{id:'content',kind:'visual',description:id==='bouquet'?'Each source is represented':'Only the requested flower is present'}]:[]),
        {id:'format',kind:'structural',rule:'media_type',description:'Image'}
      ]})),
    bindings:nodes.map(id=>({itemId:id,nodeId:id,output:'images'}))
  };
  if(contract) {
    const planned=await post('goal',{parentRunId:owner.id,acceptance});
    assert.equal(planned.statusCode,200,planned.body);
  }
  const createExecution=async({nodeId,automatic=true}:{nodeId?:string;automatic?:boolean}={})=>{
    const options={scope:nodeId?'node':'all',...(nodeId?{nodeId}:{})};
    const response=automatic ? await post('runs',{...options,requestId:`seed-${nodeId??'all'}`,parentRunId:owner.id,
      expectedRevision:(await app.store.getTask(task.id))!.revision}) :
      await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{...options,operation:'execute'}});
    assert.equal(response.statusCode,200,response.body);
    const execution=automatic ? response.json().run : response.json();
    assert(await app.store.claimRun(execution.id));
    return execution;
  };
  const makeOutput=async(runId:string,nodeId:string,version=1,references:unknown[]=[],prompt=nodeId)=>{
    const id=`asset-${nodeId}-${version}`;
    const startedAt=`2026-12-01T00:00:0${version}.000Z`;
    const sourceHash=createHash('sha256').update(id).digest('hex');
    const asset={assetId:id,version,mimeType:'image/png'};
    const nodeRunId=`record-${nodeId}-${version}`;
    await app.store.insertAsset({
      id,taskId:task.id,kind:'generated',filename:nodeId+'.png',mimeType:'image/png',url:`/api/assets/${id}/file`,
      nodeId,version,createdAt:startedAt,metadata:{nodeRunId,storage:{sha256:sourceHash}}
    });
    await app.store.upsertNodeRun({
      id:nodeRunId,runId,taskId:task.id,nodeId,nodeType:'image.generate',definitionVersion:1,status:'succeeded',
      inputs:{prompt,...(nodeId==='bouquet'?{references}:{})},outputs:{images:[asset]},startedAt,finishedAt:startedAt
    });
    return asset;
  };
  let execution;
  if(produce) {
    execution=await createExecution({automatic:contract});
    const references=[];
    for(const id of sources) references.push(await makeOutput(execution.id,id));
    await makeOutput(execution.id,'bouquet',1,partialSources?references.slice(0,4):references);
    if(extraImage) await makeOutput(execution.id,'extra');
    await app.store.finishRun(execution.id,'succeeded');
  }
  return {app,config,dir,task,owner,message,raw,edited,acceptance,post,report,edit,chat,execution,createExecution,makeOutput};
}

test('delivery compares a composite with sources in 3+2 batches and assigns leaf checks in the same batches',async t=>{
  const {report,raw,message}=await setup(t);
  const state=await report();
  assert.deepEqual(state.requirements,[{messageId:message.id,text:raw}]);
  assert.equal(state.status,'not_checked');
  assert.deepEqual(state.batches.map((batch:any)=>batch.images.map((image:any)=>image.assetId)),[
    ['asset-bouquet-1','asset-rose-1','asset-lily-1','asset-iris-1'],
    ['asset-bouquet-1','asset-tulip-1','asset-daisy-1']
  ]);
  assert.deepEqual(state.batches.map((batch:any)=>batch.assignments.map((assignment:any)=>[assignment.itemId,assignment.checkId])),[
    [['bouquet','content'],['rose','content'],['lily','content'],['iris','content'],['__goal__','requirement_coverage']],
    [['bouquet','content'],['tulip','content'],['daisy','content']]
  ]);
  assert.deepEqual(state.batches[1].assignments[0].sourceAssetIds,['asset-tulip-1','asset-daisy-1']);
  assert.deepEqual(state.batches[0].images[0],{assetId:'asset-bouquet-1',version:1,
    sourceHash:'88589163d15c4b526b0b104848d380904f08ae5f69b1875db3ab8ba9cdf70d80'});
});

test('execution image scope survives upstream failure and canvas edits on the snapshot wire',async t=>{
  const {app,config,task,owner,edit,post,createExecution}=await setup(t,{produce:false});
  await edit([
    {type:'add_node',node:{id:'prompt',type:'llm',definitionVersion:1,position:{x:0,y:0},data:{label:'Prompt'}}},
    ...['rose','lily'].map(id=>({type:'bind_input' as const,id,inputName:'prompt',value:{type:'ref' as const,content:['prompt','text']}})),
  ]);
  const failed=await createExecution({nodeId:'rose'});
  const unknown=await createExecution({nodeId:'lily'});
  const noImage=await post('runs',{scope:'node',nodeId:'prompt',parentRunId:owner.id,requestId:'scope-spoof',
    expectedRevision:(await app.store.getTask(task.id))!.revision,imageNodeIds:['rose']});
  assert.equal(noImage.statusCode,200,noImage.body);
  const nonImageRun=noImage.json().run;
  for(const [execution,status] of [[failed,'failed'],[unknown,'unknown']] as const) {
    const startedAt='2026-12-01T00:00:00.000Z';
    await app.store.upsertNodeRun({id:'prompt-'+status,runId:execution.id,taskId:task.id,nodeId:'prompt',nodeType:'llm',
      definitionVersion:1,status,inputs:{},startedAt,finishedAt:startedAt});
    await app.store.finishRun(execution.id,status,'upstream '+status);
  }
  const legacyDb=new SQLiteDb(config.databasePath);
  try {
    // A row written before this release has the captured graph but no scope field.
    assert.equal(await legacyDb.exec("UPDATE media_workflow_runs SET body=json_remove(body,'$.imageNodeIds'),input_snapshot=json_remove(input_snapshot,'$.run.imageNodeIds') WHERE id=?",[unknown.id]),1);
  } finally { await legacyDb.close(); }
  await edit(['bouquet','rose','lily'].map(id=>({type:'remove_node',id})));
  const wire=await app.inject({method:'GET',url:`/internal/tasks/${task.id}`,headers:{'x-internal-token':'local'}});
  assert.equal(wire.statusCode,200,wire.body);
  const snapshot=wire.json();
  assert.deepEqual(snapshot.nodeRuns.map((record:any)=>[record.nodeType,record.status]).sort(),[['llm','failed'],['llm','unknown']]);
  const record=(id:string)=>snapshot.runs.find((run:any)=>run.id===id);
  assert.deepEqual(record(failed.id).imageNodeIds,['rose']);
  assert.deepEqual(record(unknown.id).imageNodeIds,['lily']);
  assert.deepEqual(record(nonImageRun.id).imageNodeIds,[]);
  assert(snapshot.runs.some((run:any)=>run.operation==='resume'&&run.parentRunId===failed.id));
});

test('a composite output-only check occurs once and its source check covers both comparisons',async t=>{
  const {app,task,post,chat,report,acceptance}=await setup(t);
  const run=await chat('Check the bouquet has no text and shows every source flower.');
  const message=(await app.store.getTask(task.id))!.messages.at(-1)!;
  const updated={...acceptance,revision:2,sourceMessageIds:[...acceptance.sourceMessageIds,message.id],items:acceptance.items.map(item=>
    item.id!=='bouquet'?item:{...item,checks:[
      {id:'no-text',kind:'visual',scope:'output',description:'No text on the bouquet image'},
      {id:'all-sources',kind:'visual',scope:'sources',description:'Each source in the comparison is represented'}
    ]})};
  assert.equal((await post('goal',{parentRunId:run.id,acceptance:updated})).statusCode,200);
  const state=await report();
  const bouquetChecks=state.batches.map((batch:DeliveryBatch)=>batch.assignments.filter(assignment=>assignment.itemId==='bouquet'));
  assert.deepEqual(bouquetChecks[0],[
    {itemId:'bouquet',checkId:'no-text',description:'No text on the bouquet image',outputAssetIds:['asset-bouquet-1']},
    {itemId:'bouquet',checkId:'all-sources',description:'Each source in the comparison is represented',
      outputAssetIds:['asset-bouquet-1'],sourceAssetIds:['asset-rose-1','asset-lily-1','asset-iris-1']}
  ]);
  assert.deepEqual(bouquetChecks[1],[
    {itemId:'bouquet',checkId:'all-sources',description:'Each source in the comparison is represented',
      outputAssetIds:['asset-bouquet-1'],sourceAssetIds:['asset-tulip-1','asset-daisy-1']}
  ]);
  const {session}=(await post('delivery/sessions',{parentRunId:run.id,requestKind:'user_review'})).json();
  for(const [index,batch] of (session.batches as DeliveryBatch[]).entries()) {
    const base={parentRunId:run.id,batchId:batch.id};
    const path=`delivery/sessions/${session.id}`;
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    assert.equal((await post(path+'/reviews',{...base,results:decisions(batch)})).statusCode,200);
    const checks=(await report()).items.find((item:any)=>item.id==='bouquet').checks;
    assert.deepEqual(checks.map((check:any)=>[check.id,check.scope,check.verdict]),[
      ['no-text','output','passed'],['all-sources','sources',index===0?'not_checked':'passed']
    ]);
  }
});

test('only the platform finding for missing actual references carries system provenance',async t=>{
  const {app,task,owner,post,report,acceptance,createExecution,makeOutput}=await setup(t,{produce:false,contract:false});
  const checks=[{id:'source-coverage',kind:'visual',scope:'sources',description:'Compare actual source references'},
    {id:'output',kind:'visual',scope:'output',description:'Inspect the output'}];
  const item={...acceptance.items.find(item=>item.id==='rose')!,checks};
  const contract={...acceptance,items:[item],bindings:acceptance.bindings.filter(binding=>binding.itemId===item.id)};
  assert.equal((await post('goal',{parentRunId:owner.id,acceptance:contract})).statusCode,200);
  const run=await createExecution({nodeId:'rose'});
  await makeOutput(run.id,'rose');
  await app.store.finishRun(run.id,'succeeded');
  const {session}=(await post('delivery/sessions',{parentRunId:owner.id,requestKind:'user_review'})).json();
  const batch=session.batches[0] as DeliveryBatch;
  const text='至少一张交付图没有可核对的实际参考图';
  const base={parentRunId:owner.id,batchId:batch.id};
  const path=`delivery/sessions/${session.id}`;
  assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
  assert.equal((await post(path+'/reviews',{...base,results:decisions(batch).map(result=>result.checkId==='output'?
    {...result,findings:[text]}:result)})).statusCode,200);
  const [sourceCheck,outputCheck]=(await report()).items[0].checks;
  assert.equal(sourceCheck.verdict,'not_checked');
  assert.equal(sourceCheck.systemFindingCode,'ACTUAL_REFERENCE_MISSING');
  assert.equal(sourceCheck.findings.at(-1),text);
  assert.equal(outputCheck.systemFindingCode,undefined);
  assert.deepEqual(outputCheck.findings,[text]);
  const activity=await app.store.activityDetail(task.id,'goal:'+owner.goalId);
  assert.equal(activity.delivery?.items[0].checks[0].systemFindingCode,'ACTUAL_REFERENCE_MISSING');
});

test('a multi-output item checks each actual image when both appear in one comparison',async t=>{
  const {app,task,owner,post,report,edit,acceptance,createExecution,makeOutput}=await setup(t,{produce:false,contract:false});
  await edit([
    {type:'update_node',id:'rose',data:{config:{count:2}}},
    {type:'set_edges',edges:[]},
    {type:'bind_input',id:'bouquet',inputName:'references',value:{type:'ref',content:['rose','images']}}
  ]);
  const updated={...acceptance,items:acceptance.items.filter(item=>['rose','bouquet'].includes(item.id)).map(item=>
    item.id==='rose'?{...item,expectedCount:2,production:'batch',
      checks:[{id:'no-text',kind:'visual',scope:'output',description:'No text on this one rose output'}]}:{...item,inputItemIds:['rose']}),
    bindings:acceptance.bindings.filter(binding=>['rose','bouquet'].includes(binding.itemId))};
  assert.equal((await post('goal',{parentRunId:owner.id,acceptance:updated})).statusCode,200);
  const execution=await createExecution({nodeId:'bouquet'});
  const refs=[];
  for(const version of [1,2]) {
    const id=`asset-rose-${version}`;
    await app.store.insertAsset({id,taskId:task.id,kind:'generated',filename:'rose.png',mimeType:'image/png',
      url:`/api/assets/${id}/file`,nodeId:'rose',version,createdAt:'2026-12-01T00:00:01.000Z',
      metadata:{nodeRunId:'record-rose-batch',storage:{sha256:createHash('sha256').update(id).digest('hex')}}});
    refs.push({assetId:id,version,mimeType:'image/png'});
  }
  await app.store.upsertNodeRun({id:'record-rose-batch',runId:execution.id,taskId:task.id,nodeId:'rose',nodeType:'image.generate',
    definitionVersion:1,status:'succeeded',inputs:{prompt:'rose'},config:{count:2},outputs:{images:refs},startedAt:'2026-12-01T00:00:01.000Z'});
  await makeOutput(execution.id,'bouquet',1,refs);
  await app.store.finishRun(execution.id,'succeeded');
  const batches=(await report()).batches as DeliveryBatch[];
  assert(batches.some(batch=>batch.images.map(image=>image.assetId).join(',')==='asset-bouquet-1,asset-rose-1,asset-rose-2'));
  const assignments=batches.flatMap(batch=>batch.assignments.filter(assignment=>assignment.itemId==='rose'&&assignment.checkId==='no-text')
    .map(assignment=>({targets:assignment.outputAssetIds,images:batch.images.map(image=>image.assetId)})));
  assert.deepEqual(assignments,[
    {targets:['asset-rose-1','asset-rose-2'],images:['asset-bouquet-1','asset-rose-1','asset-rose-2']}
  ]);
  assert.equal(batches.length,1);
});

test('delivery uses actual reference inputs and reports a missing source as needing adjustment',async t=>{
  const {report}=await setup(t,{partialSources:true});
  const state=await report();
  assert.equal(state.status,'needs_adjustment');
  assert(state.issues.some((issue:any)=>issue.itemId==='bouquet'&&issue.code==='REFERENCE_COVERAGE'));
  assert(state.batches.every((batch:any)=>!batch.assignments.some((assignment:any)=>assignment.itemId==='bouquet')));
});

test('pure movement preserves scope but a replacement upstream image invalidates the composite',async t=>{
  const {report,edit,app,createExecution,makeOutput}=await setup(t);
  const before=await report();
  await edit([{type:'update_node',id:'rose',position:{x:120,y:230}}]);
  const moved=await report();
  assert.equal(moved.scopeHash,before.scopeHash);
  assert.deepEqual(moved.batches,before.batches);
  const rerun=await createExecution({nodeId:'rose',automatic:false});
  await makeOutput(rerun.id,'rose',2);
  await app.store.finishRun(rerun.id,'succeeded');
  const changed=await report();
  assert.notEqual(changed.scopeHash,before.scopeHash);
  assert.equal(changed.status,'needs_adjustment');
  assert(changed.issues.some((issue:any)=>issue.itemId==='bouquet'&&issue.code==='CURRENT_INPUTS'));
});

test('changing the current upstream prompt result invalidates an image without a graph change',async t=>{
  const {app,task,report,edit,createExecution,makeOutput}=await setup(t,{produce:false});
  await edit([
    {type:'add_node',node:{id:'writer',type:'llm',position:{x:0,y:0},data:{label:'Writer',
      inputsValues:{prompt:{type:'constant',content:'Write the title'}}}}},
    {type:'set_edges',edges:[...sources.map(sourceNodeID=>({sourceNodeID,targetNodeID:'bouquet'})),
      {sourceNodeID:'writer',targetNodeID:'rose'}]},
    {type:'bind_input',id:'rose',inputName:'prompt',value:{type:'template',content:'Draw {{writer.text}}'}}
  ]);
  const recordText=async(runId:string,index:number,text:string)=>app.store.upsertNodeRun({
    id:'writer-result-'+index,runId,taskId:task.id,nodeId:'writer',nodeType:'llm',definitionVersion:1,status:'succeeded',
    inputs:{prompt:'Write the title'},outputs:{text},startedAt:`2026-12-01T00:00:0${index}.000Z`
  });
  const initial=await createExecution();
  await recordText(initial.id,1,'a red rose');
  const references=[];
  for(const id of sources) references.push(await makeOutput(initial.id,id,1,[],id==='rose'?'Draw a red rose':id));
  await makeOutput(initial.id,'bouquet',1,references);
  await app.store.finishRun(initial.id,'succeeded');
  assert.equal((await report()).status,'not_checked');
  const rerun=await createExecution({nodeId:'writer',automatic:false});
  await recordText(rerun.id,2,'a white rose');
  await app.store.finishRun(rerun.id,'succeeded');
  const state=await report();
  assert.equal(state.status,'needs_adjustment');
  assert(state.issues.some((issue:any)=>issue.code==='CURRENT_INPUTS'&&issue.itemId==='rose'));
});

async function setupPinnedReference(t:test.TestContext) {
  const {app,task,owner,post,chat,edit,acceptance,createExecution,makeOutput}=await setup(t,{produce:false,contract:false});
  await edit([
    {type:'add_node',node:{id:'writer',type:'llm',position:{x:0,y:0},data:{label:'Writer',inputsValues:{prompt:{type:'constant',content:'Choose a flower'}}}}},
    {type:'bind_input',id:'rose',inputName:'prompt',value:{type:'ref',content:['writer','text']}}
  ]);
  const recordPrompt=(runId:string,version:number,text:string)=>app.store.upsertNodeRun({
    id:'pinned-writer-'+version,runId,taskId:task.id,nodeId:'writer',nodeType:'llm',definitionVersion:1,status:'succeeded',
    inputs:{prompt:'Choose a flower'},outputs:{text},startedAt:`2026-12-01T00:00:0${version}.000Z`
  });
  const first=await createExecution({nodeId:'rose',automatic:false});
  await recordPrompt(first.id,1,'Draw a red rose');
  const pinned=await makeOutput(first.id,'rose',1,[],'Draw a red rose');
  await app.store.finishRun(first.id,'succeeded');
  const unchanged=await edit([
    {type:'set_edges',edges:[{sourceNodeID:'writer',targetNodeID:'rose'}]},
    {type:'bind_input',id:'bouquet',inputName:'references',value:{type:'constant',content:[pinned]}}
  ]);
  const rerun=await createExecution({nodeId:'writer',automatic:false});
  await recordPrompt(rerun.id,2,'Draw a white rose');
  await app.store.finishRun(rerun.id,'succeeded');
  assert.deepEqual((await app.store.getTask(task.id))!.graph,unchanged.graph);
  const selected={...acceptance,
    items:acceptance.items.filter(item=>['rose','bouquet'].includes(item.id)).map(item=>item.id==='bouquet'?{...item,inputItemIds:['rose']}:item),
    bindings:acceptance.bindings.filter(binding=>['rose','bouquet'].includes(binding.itemId))};
  return {app,task,owner,post,chat,selected,createExecution,makeOutput};
}

test('paid admission rejects a pinned declared-current source made stale by an upstream result',async t=>{
  const {app,task,owner,post,selected}=await setupPinnedReference(t);
  const saved=await post('goal',{parentRunId:owner.id,acceptance:selected});
  assert.equal(saved.statusCode,200,saved.body);
  const priorRuns=(await app.store.listRuns(task.id)).map(run=>run.id);
  const attempt=await post('runs',{parentRunId:owner.id,requestId:'stale-current-source',scope:'node',nodeId:'bouquet',
    expectedRevision:(await app.store.getTask(task.id))!.revision});
  assert.equal(attempt.statusCode,409,attempt.body);
  assert.equal(attempt.json().error.code,'INVALID_ACCEPTANCE_BINDING');
  assert.deepEqual((await app.store.listRuns(task.id)).map(run=>run.id),priorRuns);
});

test('paid admission permits an explicitly pinned old V1 that does not claim current item coverage',async t=>{
  const {app,task,post,chat,selected,createExecution,makeOutput}=await setupPinnedReference(t);
  const rerun=await createExecution({nodeId:'rose',automatic:false});
  await makeOutput(rerun.id,'rose',2,[],'Draw a white rose');
  await app.store.finishRun(rerun.id,'succeeded');
  const pinnedChat=await chat('Use my explicitly quoted red rose V1.',[{assetId:'asset-rose-1',version:1}]);
  const message=(await app.store.getTask(task.id))!.messages.at(-1)!;
  const final=selected.items.find(item=>item.id==='bouquet')!;
  const accepted={...selected,sourceMessageIds:[...selected.sourceMessageIds,message.id],items:[{...final,inputItemIds:[]}],
    bindings:selected.bindings.filter(binding=>binding.itemId==='bouquet')};
  assert.equal((await post('goal',{parentRunId:pinnedChat.id,acceptance:accepted})).statusCode,200);
  const run=await post('runs',{parentRunId:pinnedChat.id,requestId:'pinned-v1',scope:'node',nodeId:'bouquet',
    expectedRevision:(await app.store.getTask(task.id))!.revision});
  assert.equal(run.statusCode,200,run.body);
  const snapshot=await app.store.getSnapshot(run.json().run.id);
  assert.deepEqual(snapshot?.task.graph.nodes.find(node=>node.id==='bouquet')?.data.inputsValues?.references,{
    type:'constant',content:[{assetId:'asset-rose-1',version:1,mimeType:'image/png'}]
  });
});

test('paid admission requires every configured declared source output when using constants',async t=>{
  const {app,task,owner,post,edit,acceptance,createExecution,makeOutput}=await setup(t,{produce:false,contract:false});
  await edit([{type:'update_node',id:'rose',data:{config:{count:2}}}]);
  const first=await createExecution({nodeId:'rose',automatic:false});
  const only=await makeOutput(first.id,'rose');
  await app.store.finishRun(first.id,'succeeded');
  const graph=await edit([
    {type:'set_edges',edges:[]},
    {type:'bind_input',id:'bouquet',inputName:'references',value:{type:'constant',content:[only]}}
  ]);
  const accepted={...acceptance,items:acceptance.items.filter(item=>['rose','bouquet'].includes(item.id)).map(item=>
    item.id==='rose'?{...item,production:'batch',expectedCount:2}:{...item,inputItemIds:['rose']}),
    bindings:acceptance.bindings.filter(binding=>['rose','bouquet'].includes(binding.itemId)).map(binding=>
      binding.itemId==='rose'?{...binding,indexes:[0,1]}:binding)};
  assert.equal((await post('goal',{parentRunId:owner.id,acceptance:accepted})).statusCode,200);
  const result=await post('runs',{parentRunId:owner.id,requestId:'partial-constant',scope:'node',nodeId:'bouquet',expectedRevision:graph.revision});
  assert.equal(result.statusCode,409,result.body);
});

const decisions=(batch:DeliveryBatch,verdict:DeliveryVerdict='passed')=>batch.assignments.map(({itemId,checkId})=>({
  itemId,checkId,verdict,findings:[verdict==='passed'?'Checked the supplied images':'The source could not be confirmed']
}));

async function readyCompletion(t:test.TestContext) {
  const fixture=await setup(t);
  const {app,owner,post,report}=fixture;
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session}=start.json();
  for(const batch of session.batches as DeliveryBatch[]) {
    const base={parentRunId:owner.id,batchId:batch.id};
    const observed=await post(`delivery/sessions/${session.id}/observations`,{...base,images:batch.images});
    assert.equal(observed.statusCode,200,observed.body);
    const reviewed=await post(`delivery/sessions/${session.id}/reviews`,{...base,results:decisions(batch)});
    assert.equal(reviewed.statusCode,200,reviewed.body);
  }
  await app.store.finishRun(owner.id,'succeeded');
  const followup=await app.store.nextQueued('chat');assert(followup);
  assert(await app.store.claimRun(followup.id));
  const ready=await report();
  assert.equal(ready.status,'ready');
  return {...fixture,followup,ready};
}

for(const cause of ['explicit wait','resume limit']) {
  test('ready delivery preserves '+cause+' without freezing the activity',async t=>{
    const {app,task,post,followup,report}=await readyCompletion(t);
    if(cause==='explicit wait'){
      const result=await post('goal',{parentRunId:followup.id,status:'waiting_user'});
      assert.equal(result.statusCode,200,result.body);
    }else{
      await app.store.workspaceEdit(task.id,async w=>{w.goal!.resumeCount=8;});
      await app.store.finishRun(followup.id,'interrupted',undefined,'startup_recovery');
    }
    if(cause==='explicit wait')await app.store.finishRun(followup.id,'succeeded');
    const workspace=await app.store.workspace(task.id);
    assert.equal((await report()).status,'ready');
    assert.equal(workspace.goal?.questions?.some(q=>q.status==='open')??false,false);
    assert.equal(workspace.goal?.status,'waiting_user');
    assert(!workspace.events.some(e=>e.type==='goal.closed'&&e.goalId===followup.goalId));
    const activity=await app.inject({method:'GET',url:`/api/tasks/${task.id}/activities/goal:${followup.goalId}`});
    assert.equal(activity.json().historyFrozen,false);
  });
}

for(const field of ['plan','acceptance'] as const) {
  test(`completion reports which reviewed scope a changed ${field} would invalidate`,async t=>{
    const {app,task,post,report,acceptance,followup,ready}=await readyCompletion(t);
    const prior=await app.store.workspace(task.id);
    const changed=field==='plan'
      ? {plan:[{id:'update',title:'Private plan title',required:false}]}
      : {acceptance:{...acceptance,revision:2}};
    const rejected=await post('goal',{parentRunId:followup.id,status:'completed',...changed});
    assert.equal(rejected.statusCode,409,rejected.body);
    const {error}=rejected.json();
    assert.equal(error.code,'DELIVERY_SCOPE_CHANGED');
    assert.deepEqual(error.details,{submission:'not_sent',currentStatus:'ready',requestedStatus:'not_checked',
      currentScopeHash:ready.scopeHash,requestedScopeHash:error.details.requestedScopeHash,changedFields:[field],
      nextAction:'retry_status_only_or_review_changed_scope'});
    assert.match(error.details.requestedScopeHash,/^[\da-f]{64}$/);
    assert.notEqual(error.details.requestedScopeHash,ready.scopeHash);
    assert(!rejected.body.includes('Private plan title'));
    const after=await app.store.workspace(task.id);
    assert.deepEqual(after.goal,prior.goal);
    assert.deepEqual(after.events,prior.events);
    assert.equal((await report()).scopeHash,ready.scopeHash);
    assert.equal(after.delivery?.status,'ready');
  });
}

test('status-only completion can be replayed once the API accepted it without rewriting the reviewed scope',async t=>{
  const {app,task,post,report,followup,ready}=await readyCompletion(t);
  const payload={parentRunId:followup.id,status:'completed'};
  const completed=await post('goal',payload);
  assert.equal(completed.statusCode,200,completed.body);
  const after=await app.store.workspace(task.id);
  const replay=await post('goal',payload);
  assert.equal(replay.statusCode,200,replay.body);
  assert.deepEqual(replay.json(),completed.json());
  assert.deepEqual((await app.store.workspace(task.id)).events,after.events);
  assert.equal((await report()).scopeHash,ready.scopeHash);
});

test('a scope diagnostic stays known-unsent and bounded when the tool failure is restored',async t=>{
  const {app,task,followup,ready}=await readyCompletion(t);
  const prefix=`/internal/tasks/${task.id}/runs/${followup.id}`;
  const headers={'x-internal-token':'local'};
  const details={submission:'not_sent',currentStatus:'ready',requestedStatus:'not_checked',currentScopeHash:ready.scopeHash,
    requestedScopeHash:'a'.repeat(64),changedFields:['plan'],nextAction:'retry_status_only_or_review_changed_scope'};
  const problem={code:'DELIVERY_SCOPE_CHANGED',message:'The requested plan changes the reviewed scope',scope:'b'.repeat(64),submission:'not_sent',
    details:{...details,raw:'Private diagnostic text'}};
  const saved=await app.inject({method:'POST',url:prefix+'/events',headers,payload:{id:'scope-failure',type:'tool.failed',toolName:'update_task_goal',problem}});
  assert.equal(saved.statusCode,200,saved.body);
  const restored=await app.inject({method:'GET',url:`/api/tasks/${task.id}/conversation-events`,headers});
  assert.equal(restored.statusCode,200,restored.body);
  assert.deepEqual(restored.json().events.find((event:any)=>event.id==='scope-failure')?.problem,{...problem,details});
  const activity=await app.inject({method:'GET',url:`/api/tasks/${task.id}/activities/goal:${followup.goalId}`});
  assert.equal(activity.statusCode,200,activity.body);
  assert.deepEqual(activity.json().issues.find((issue:any)=>issue.code===problem.code)?.details,details);
  const restoredContext=await app.inject({method:'GET',url:`/internal/tasks/${task.id}/canvas-context`,headers});
  assert.equal(restoredContext.statusCode,200,restoredContext.body);
  assert.deepEqual(restoredContext.json().control.diagnostics.items.find((issue:any)=>issue.code===problem.code)?.details,details);
});

for(const guard of ['active execution','unknown execution','unknown follow-up','open question','stop','manual semantic edit'] as const) {
  test(`status-only completion remains blocked by ${guard}`,async t=>{
    const {app,task,post,followup,edit,report}=await readyCompletion(t);
    if(guard==='active execution'||guard==='unknown execution') {
      const execution=await post('runs',{parentRunId:followup.id,requestId:'new-work',scope:'node',nodeId:'rose',
        expectedRevision:(await app.store.getTask(task.id))!.revision});
      assert.equal(execution.statusCode,200,execution.body);
      const {run}=execution.json();
      assert(await app.store.claimRun(run.id));
      if(guard==='unknown execution')await app.store.completeExecution(task.id,run.id,'unknown');
    } else if(guard==='unknown follow-up') {
      await app.store.createRun({id:'unresolved-followup',taskId:task.id,goalId:followup.goalId,operation:'resume',status:'unknown',
        inputRevision:(await app.store.getTask(task.id))!.revision,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
      assert.equal((await report()).status,'ready');
    } else if(guard==='open question') {
      const asked=await post('questions',{id:'confirmation',parentRunId:followup.id,text:'Which version?',options:[],nodeIds:[]});
      assert.equal(asked.statusCode,200,asked.body);
    } else if(guard==='stop') {
      await app.store.stopGoal(task.id,followup.goalId);
    } else {
      await edit([{type:'bind_input',id:'rose',inputName:'prompt',value:{type:'constant',content:'manual prompt update'}}]);
      assert.equal((await report()).status,'needs_adjustment');
    }
    const before=await app.store.workspace(task.id);
    const rejected=await post('goal',{parentRunId:followup.id,status:'completed'});
    assert.equal(rejected.statusCode,409,rejected.body);
    assert.equal(rejected.json().error.code,['open question','stop'].includes(guard)?'GOAL_STOPPED':'GOAL_NOT_READY');
    const after=await app.store.workspace(task.id);
    assert.deepEqual(after.goal,before.goal);
    assert.deepEqual(after.events,before.events);
  });
}

test('frozen activity identifies a legacy empty coverage declaration while retaining other review evidence',async t=>{
  const {app,task,followup,post}=await readyCompletion(t);
  assert.equal((await post('goal',{parentRunId:followup.id,status:'completed'})).statusCode,200);
  await app.store.finishRun(followup.id,'succeeded');
  const historical=await app.store.workspaceEdit(task.id,async w=>{
    const closure=w.activityClosures![followup.goalId];
    assert.equal(closure.delivery!.status,'ready');
    const contract=closure.goal.acceptance!;
    const definition=contract.items.find(item=>item.id==='bouquet')!;
    const check={id:'old-coverage',kind:'structural',rule:'reference_coverage',description:'Cover declared sources'} as const;
    definition.inputItemIds=[];
    definition.checks.push(check);
    w.goal!.acceptance=contract;
    const bouquet=closure.delivery!.items.find(item=>item.id==='bouquet')!;
    bouquet.checks.push({...check,verdict:'passed',findings:[]});
    return structuredClone(closure);
  });
  const response=await app.inject({method:'GET',url:`/api/tasks/${task.id}/activities/goal:${followup.goalId}`});
  assert.equal(response.statusCode,200,response.body);
  const activity=response.json();
  assert.equal(activity.historyFrozen,true);
  assert.equal(activity.canContinue,true);
  assert.equal(activity.delivery.status,'needs_plan');
  assert(activity.delivery.issues.some((issue:any)=>issue.code==='REFERENCE_COVERAGE_SOURCES_REQUIRED'&&issue.itemId==='bouquet'));
  const bouquet=activity.delivery.items.find((item:any)=>item.id==='bouquet');
  assert(bouquet.checks.find((check:any)=>check.id==='old-coverage').verdict!=='passed');
  assert.equal(bouquet.checks.find((check:any)=>check.id==='content').verdict,'passed');
  assert.deepEqual(bouquet.outputs,historical.delivery!.items.find(item=>item.id==='bouquet')!.outputs);
  assert.equal(activity.delivery.scopeHash,historical.delivery!.scopeHash);
  await app.store.workspaceEdit(task.id,async w=>assert.deepEqual(w.activityClosures![followup.goalId],historical));
});

test('only authoritative results for both batches unlock completion',async t=>{
  const {app,task,owner,post,report}=await setup(t);
  assert.equal((await post('workspace/entries',{kind:'review',title:'Old notes',content:'all passed'})).statusCode,200);
  assert.equal((await post('goal',{parentRunId:owner.id,status:'completed'})).statusCode,409);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session,report:opened}=start.json();
  assert.equal(opened.status,'reviewing');
  assert.equal(session.id,opened.session.id);
  assert.deepEqual(session.observations,[]);
  assert.deepEqual(session.reviews,[]);
  for(const [index,batch] of (session.batches as DeliveryBatch[]).entries()) {
    const base={parentRunId:owner.id,batchId:batch.id};
    const observed=await post(`delivery/sessions/${session.id}/observations`,{...base,images:batch.images});
    assert.equal(observed.statusCode,200,observed.body);
    const review=await post(`delivery/sessions/${session.id}/reviews`,{...base,results:decisions(batch)});
    assert.equal(review.statusCode,200,review.body);
    const state=await report();
    assert.equal(state.items.find((item:any)=>item.id==='bouquet').checks[0].verdict,index===0?'not_checked':'passed');
    assert.equal(state.session.reviews.length,index+1);
    const complete=await post('goal',{parentRunId:owner.id,status:'completed'});
    assert.equal(complete.statusCode,409,complete.body);
  }
  // A completed review does not discard the queued result-follow-up turn.
  await app.store.finishRun(owner.id,'succeeded');
  const followup=await app.store.nextQueued('chat');assert(followup);
  assert(await app.store.claimRun(followup.id));
  const complete=await post('goal',{parentRunId:followup.id,status:'completed'});
  assert.equal(complete.statusCode,200,complete.body);
  await app.store.finishRun(followup.id,'succeeded');
  const workspace=await app.store.workspace(task.id);
  assert.equal(workspace.delivery?.status,'ready');
  assert.equal(workspace.goal?.status,'completed');
  assert.equal(workspace.entries[0].content,'all passed');
});

test('a legacy manually produced image still needs acceptance before completing the goal',async t=>{
  const {app,task,owner,post,report}=await setup(t,{contract:false});
  const denied=await post('goal',{parentRunId:owner.id,status:'deliverable'});
  assert.equal(denied.statusCode,409,denied.body);
  const delivery=await report();
  assert.equal(delivery.status,'needs_plan');
  assert.equal(delivery.acceptanceRevision,null);
  assert(delivery.issues.some((issue:any)=>issue.code==='IMAGE_ACCEPTANCE_REQUIRED'));
  assert(!(await app.store.workspace(task.id)).events.some(event=>event.type==='goal.image_work_declared'));
});

test('a text conversation with no acceptance does not declare image work',async t=>{
  const {report}=await setup(t,{produce:false,contract:false});
  const delivery=await report();
  assert.deepEqual(delivery.issues.map((issue:any)=>issue.code),['ACCEPTANCE_REQUIRED']);
});

test('reviews require exact identities and assignments, and conflict on changed replay',async t=>{
  const {app,owner,post}=await setup(t);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session}=start.json();
  const path=`delivery/sessions/${session.id}`;
  const batch:DeliveryBatch=session.batches[0];
  const base={parentRunId:owner.id,batchId:batch.id};
  const rogue=(await app.store.nextQueued('chat'))!;
  assert(await app.store.claimRun(rogue.id));
  for(const payload of [
    {...base,parentRunId:rogue.id,images:batch.images},
    {...base,images:[{...batch.images[0],assetId:'foreign'},...batch.images.slice(1)]},
    {...base,images:[{...batch.images[0],sourceHash:'a'.repeat(64)},...batch.images.slice(1)]}
  ]) assert((await post(path+'/observations',payload)).statusCode>=400);
  assert.equal((await post(path+'/reviews',{...base,results:decisions(batch)})).statusCode,409);
  const valid={...base,images:batch.images};
  assert.equal((await post(path+'/observations',valid)).statusCode,200);
  assert.equal((await post(path+'/observations',valid)).statusCode,200);
  assert.equal((await post(path+'/observations',{...valid,images:[...batch.images].reverse()})).statusCode,409);
  const results=decisions(batch);
  for(const invalid of [results.slice(1),[{...results[0],checkId:'unassigned'},...results.slice(1)]])
    assert.equal((await post(path+'/reviews',{...base,results:invalid})).statusCode,400);
  assert.equal((await post(path+'/reviews',{...base,results})).statusCode,200);
  assert.equal((await post(path+'/reviews',{...base,results})).statusCode,200);
  const changed=await post(path+'/reviews',{...base,results:decisions(batch,'failed')});
  assert.equal(changed.statusCode,409,changed.body);
  assert.equal(changed.json().error.code,'IDEMPOTENCY_CONFLICT');
});

for(const outcome of ['failed','not_checked'] as const) test(`a ${outcome} comparison controls the aggregate verdict`,async t=>{
  const {owner,post,report}=await setup(t);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session}=start.json();
  for(const [index,batch] of (session.batches as DeliveryBatch[]).entries()) {
    const base={parentRunId:owner.id,batchId:batch.id};
    const path=`delivery/sessions/${session.id}`;
    if(index===0 && outcome==='not_checked') {
      const mixed=decisions(batch,'not_checked');
      mixed[0].verdict='passed';
      assert.equal((await post(path+'/reviews',{...base,results:mixed})).statusCode,409);
      const emptyFindings=decisions(batch,'not_checked');
      emptyFindings[0].findings=[];
      assert.equal((await post(path+'/reviews',{...base,results:emptyFindings})).statusCode,400);
    } else assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    const results=index===0 ? decisions(batch,outcome) : decisions(batch);
    const reviewed=await post(path+'/reviews',{...base,results});
    assert.equal(reviewed.statusCode,200,reviewed.body);
  }
  const state=await report();
  assert.equal(state.status,outcome==='failed'?'needs_adjustment':'not_checked');
  assert.equal(state.items.find((item:any)=>item.id==='bouquet').checks[0].verdict,outcome);
  assert.equal((await post('goal',{parentRunId:owner.id,status:'deliverable'})).statusCode,409);
});

test('only the current real chat can rereview, with a new authoritative attempt on identical pixels',async t=>{
  const {app,task,owner,post,chat,report}=await setup(t);
  const resume=(await app.store.nextQueued('chat'))!;
  assert.equal(resume.operation,'resume');
  assert(await app.store.claimRun(resume.id));
  const denied=await post('delivery/sessions',{parentRunId:resume.id,requestKind:'user_review'});
  assert.equal(denied.statusCode,409,denied.body);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session}=start.json();
  const path=`delivery/sessions/${session.id}`;
  for(const batch of session.batches as DeliveryBatch[]) {
    const base={parentRunId:owner.id,batchId:batch.id};
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    assert.equal((await post(path+'/reviews',{...base,results:decisions(batch)})).statusCode,200);
  }
  assert.equal((await report()).status,'ready');
  const rereviewer=await chat('请重新仔细审阅每张图。');
  const fresh={parentRunId:rereviewer.id,requestKind:'user_review'};
  const response=await post('delivery/sessions',fresh);
  assert.equal(response.statusCode,200,response.body);
  const current=response.json();
  assert.equal(current.session.scopeHash,session.scopeHash);
  assert.equal(current.session.attempt,2);
  assert.notEqual(current.session.id,session.id);
  assert.equal(current.report.status,'reviewing');
  assert.equal((await post('delivery/sessions',fresh)).json().session.id,current.session.id);
  assert.equal((await post('goal',{parentRunId:rereviewer.id,status:'completed'})).statusCode,409);
  const oldBatch:DeliveryBatch=session.batches[0];
  assert.equal((await post(path+'/observations',{parentRunId:owner.id,batchId:oldBatch.id,images:oldBatch.images})).statusCode,409);
  assert.equal((await app.store.workspace(task.id)).delivery?.session?.id,current.session.id);
});

test('concurrent automatic claims are one attempt and cancellation blocks late writers',async t=>{
  const {app,owner,post,chat,report}=await setup(t);
  const other=(await app.store.nextQueued('chat'))!;
  assert(await app.store.claimRun(other.id));
  const contenders=[owner,other];
  const claims=await Promise.all(contenders.map(run=>post('delivery/sessions',{parentRunId:run.id,requestKind:'automatic'})));
  for(const claim of claims) assert.equal(claim.statusCode,200,claim.body);
  const session=claims[0].json().session;
  assert.equal(claims[1].json().session.id,session.id);
  assert(contenders.some(run=>run.id===session.ownerRunId));
  await app.store.requestCancel(session.ownerRunId);
  const batch:DeliveryBatch=session.batches[0];
  assert.equal((await post(`delivery/sessions/${session.id}/observations`,{parentRunId:session.ownerRunId,batchId:batch.id,images:batch.images})).statusCode,409);
  assert.equal((await report()).status,'not_checked');
  const continuing=await chat('继续检查未核实的交付项。');
  const newClaim=await post('delivery/sessions',{parentRunId:continuing.id,requestKind:'user_review'});
  assert.equal(newClaim.statusCode,200,newClaim.body);
  assert.equal(newClaim.json().session.attempt,2);
});

test('restart preserves reviewed batches and leaves incomplete actions unchecked without replay',async t=>{
  const {app,config,task,owner,post}=await setup(t);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session}=start.json();
  const [first,second]:DeliveryBatch[]=session.batches;
  const path=`delivery/sessions/${session.id}`;
  assert.equal((await post(path+'/observations',{parentRunId:owner.id,batchId:first.id,images:first.images})).statusCode,200);
  assert.equal((await post(path+'/reviews',{parentRunId:owner.id,batchId:first.id,results:decisions(first)})).statusCode,200);
  assert.equal((await post(path+'/observations',{parentRunId:owner.id,batchId:second.id,images:second.images})).statusCode,200);
  await app.close();
  const reopened=await Store.open({databasePath:config.databasePath});
  try {
    const state=await reopened.deliveryReport(task.id);
    assert.equal(state.status,'not_checked');
    assert.equal(state.session?.id,session.id);
    assert.deepEqual(state.session?.reviews,[{batchId:first.id,results:decisions(first)}]);
    assert.equal(state.session?.observations.length,2);
    assert.equal(await reopened.nextQueued('execution'),undefined);
    const resume=await reopened.nextQueued('chat');
    assert(resume && await reopened.claimRun(resume.id));
    const repeated=await reopened.startDeliverySession(task.id,{parentRunId:resume.id,requestKind:'automatic'});
    assert.equal(repeated.session.id,session.id);
    assert.equal(repeated.session.ownerRunId,owner.id);
    assert.equal(repeated.session.status,'not_checked');
  } finally { await reopened.close(); }
});

test('missing-only continuation copies stable completed decisions and still requires fresh coverage after cancellation',async t=>{
  const {app,owner,chat,report,post}=await setup(t,{extraImage:true});
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  const {session:source}=start.json();
  assert.equal(source.batches.length,3);
  const [first,second,third]:DeliveryBatch[]=source.batches;
  const oldPath=`delivery/sessions/${source.id}`;
  for(const batch of [first,second,third]) {
    const base={parentRunId:owner.id,batchId:batch.id};
    assert.equal((await post(oldPath+'/observations',{...base,images:batch.images})).statusCode,200);
    if(batch!==third) assert.equal((await post(oldPath+'/reviews',{...base,results:decisions(batch,batch===second?'failed':'passed')})).statusCode,200);
  }
  await app.store.requestCancel(owner.id);
  const resume=(await app.store.nextQueued('chat'))!;
  assert.equal(resume.operation,'resume');
  assert(await app.store.claimRun(resume.id));
  assert.equal((await post('delivery/sessions',{parentRunId:resume.id,requestKind:'user_review',reviewMode:'missing_only'})).statusCode,409);
  assert.equal((await post('delivery/sessions',{parentRunId:resume.id,requestKind:'automatic',reviewMode:'missing_only'})).statusCode,400);
  const continuing=await chat('只检查还没有结论的交付项。');
  const fresh={parentRunId:continuing.id,requestKind:'user_review',reviewMode:'missing_only'};
  const claim=await post('delivery/sessions',fresh);
  assert.equal(claim.statusCode,200,claim.body);
  const {session,report:current}=claim.json();
  assert.equal(session.attempt,2);
  assert.equal(session.reviewMode,'missing_only');
  assert.equal(session.status,'reviewing');
  assert.notEqual(current.status,'ready');
  assert.equal((await post('goal',{parentRunId:continuing.id,status:'completed'})).statusCode,409);
  assert.equal(session.requirementsHash,current.requirementsHash);
  assert.notEqual(session.requirementsHash,source.requirementsHash);
  assert.deepEqual(current.requirements.map((row:any)=>row.text).slice(-1),['只检查还没有结论的交付项。']);
  const provenance=(batch:DeliveryBatch)=>({sessionId:source.id,batchId:batch.id});
  assert.deepEqual(session.observations,[{batchId:second.id,images:second.images,reusedFrom:provenance(second)}]);
  assert.deepEqual(session.reviews,[{batchId:second.id,results:decisions(second,'failed').map(row=>({...row,reusedFrom:provenance(second)})),
    reusedFrom:provenance(second)}]);
  assert.deepEqual(session.reusedResults,[{batchId:first.id,results:decisions(first)
    .filter(row=>row.itemId!=='__goal__').map(row=>({...row,reusedFrom:provenance(first)}))}]);
  assert.equal((await post('delivery/sessions',fresh)).json().session.id,session.id);
  const conflicting=await post('delivery/sessions',{...fresh,reviewMode:'full'});
  assert.equal(conflicting.statusCode,409,conflicting.body);
  assert.equal((await report()).session.id,session.id);
  assert.equal((await post(oldPath+'/reviews',{parentRunId:owner.id,batchId:third.id,results:decisions(third)})).statusCode,409);

  const path=`delivery/sessions/${session.id}`;
  for(const batch of [first,third]) {
    const base={parentRunId:continuing.id,batchId:batch.id};
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    if(batch===first) assert.equal((await post(path+'/reviews',{...base,results:decisions(first)})).statusCode,400);
    const pending=decisions(batch).filter(row=>batch!==first||row.itemId==='__goal__');
    const saved=await post(path+'/reviews',{...base,results:pending});
    assert.equal(saved.statusCode,200,saved.body);
  }
  const finished=(await report()).session;
  assert.equal(finished.status,'needs_adjustment');
  const freshFirst=finished.reviews.find((row:any)=>row.batchId===first.id);
  assert.deepEqual(freshFirst.results.find((row:any)=>row.itemId==='__goal__'),decisions(first).find(row=>row.itemId==='__goal__'));
  assert.deepEqual(freshFirst.results.filter((row:any)=>row.itemId!=='__goal__'),session.reusedResults[0].results);
  assert.equal(finished.observations.find((row:any)=>row.batchId===first.id).reusedFrom,undefined);

  const chained=await chat('还是只检查缺失项。');
  const thirdClaim=(await post('delivery/sessions',{...fresh,parentRunId:chained.id})).json().session;
  assert.equal(thirdClaim.attempt,3);
  assert.equal(thirdClaim.observations.find((row:any)=>row.batchId===second.id).reusedFrom.sessionId,source.id);
  assert(thirdClaim.reusedResults[0].results.every((row:any)=>row.reusedFrom.sessionId===source.id));
  assert.equal(thirdClaim.reviews.flatMap((review:any)=>review.results).some((row:any)=>row.itemId==='__goal__'),false);
});

test('missing-only rechecks an unchecked decision from the newest attempt even if an older attempt passed it',async t=>{
  const {app,owner,chat,post}=await setup(t);
  const {session:old}=(await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'})).json();
  const save=async(session:any,runId:string,batch:DeliveryBatch,results:ReturnType<typeof decisions>)=>{
    const path=`delivery/sessions/${session.id}`;
    const base={parentRunId:runId,batchId:batch.id};
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    assert.equal((await post(path+'/reviews',{...base,results})).statusCode,200);
  };
  for(const batch of old.batches) await save(old,owner.id,batch,decisions(batch));
  const newer=await chat('把所有现有图片再检查一遍。');
  const {session:latest}=(await post('delivery/sessions',{parentRunId:newer.id,requestKind:'user_review'})).json();
  const [first,second]:DeliveryBatch[]=latest.batches;
  const firstResults=decisions(first).map(result=>result.itemId==='rose'
    ? {...result,verdict:'not_checked' as const,findings:['Rose colour was hard to see.']}
    : result);
  await save(latest,newer.id,first,firstResults);
  await app.store.requestCancel(newer.id);

  const continuing=await chat('只补查没有结果的交付条件。');
  const {session}=(await post('delivery/sessions',{parentRunId:continuing.id,requestKind:'user_review',reviewMode:'missing_only'})).json();
  assert.deepEqual(session.reviews,[]);
  assert.deepEqual(session.observations,[]);
  assert.deepEqual(session.reusedResults,[{batchId:first.id,results:firstResults
    .filter(row=>row.itemId!=='__goal__'&&row.verdict==='passed')
    .map(row=>({...row,reusedFrom:{sessionId:latest.id,batchId:first.id}}))}]);
  assert.equal(session.reusedResults.some((row:any)=>row.batchId===second.id),false);
});

for(const change of ['requirements','contract','image'] as const) test(`missing-only does not reuse decisions after changed ${change}`,async t=>{
  const {app,task,owner,chat,report,post,acceptance,execution,makeOutput}=await setup(t);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  const {session:source}=start.json();
  const [first]:DeliveryBatch[]=source.batches;
  const oldPath=`delivery/sessions/${source.id}`;
  const base={parentRunId:owner.id,batchId:first.id};
  assert.equal((await post(oldPath+'/observations',{...base,images:first.images})).statusCode,200);
  assert.equal((await post(oldPath+'/reviews',{...base,results:decisions(first)})).statusCode,200);
  await app.store.requestCancel(owner.id);
  if(change==='requirements') await chat('Correction: use purple flowers.');
  if(change==='image') await makeOutput(execution!.id,'rose',2);
  const continuing=await chat('只检查还没有结论的交付项。');
  if(change==='contract') {
    const newMessage=(await app.store.getTask(task.id))!.messages.find(row=>row.runId===continuing.id&&row.role==='user')!;
    const revised={...acceptance,revision:2,sourceMessageIds:[...acceptance.sourceMessageIds,newMessage.id],
      items:acceptance.items.map(item=>item.id==='rose'?{...item,description:'A purple rose'}:item)};
    const saved=await post('goal',{parentRunId:continuing.id,acceptance:revised});
    assert.equal(saved.statusCode,200,saved.body);
  }
  const claim=await post('delivery/sessions',{parentRunId:continuing.id,requestKind:'user_review',reviewMode:'missing_only'});
  assert.equal(claim.statusCode,200,claim.body);
  const {session}=claim.json();
  assert.equal(session.reviewMode,'missing_only');
  assert.notEqual(session.id,source.id);
  assert.equal(session.observations.length,0);
  assert.equal(session.reviews.length,0);
  assert.equal(session.reusedResults?.length??0,0);
  assert.equal((await report()).session.id,session.id);
});

test('unobserved zero-assignment batches need a concrete reason and block completion',async t=>{
  const {owner,post,report,chat}=await setup(t,{extraImage:true,extraVisual:false});
  const {session}=(await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'})).json();
  const pure:DeliveryBatch=session.batches.at(-1);
  assert.deepEqual(pure.assignments,[]);
  const path=`delivery/sessions/${session.id}`;
  for(const batch of session.batches.slice(0,-1) as DeliveryBatch[]) {
    const base={parentRunId:owner.id,batchId:batch.id};
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    assert.equal((await post(path+'/reviews',{...base,results:decisions(batch)})).statusCode,200);
  }
  const unchecked={parentRunId:owner.id,batchId:pure.id,results:[]};
  assert.equal((await post(path+'/reviews',unchecked)).statusCode,400);
  const reason='没有读取到固定版本的附加图像。';
  assert.equal((await post(path+'/reviews',{...unchecked,notCheckedReason:reason})).statusCode,200);
  const current=await report();
  assert.deepEqual(current.session.reviews.at(-1),{batchId:pure.id,results:[],notCheckedReason:reason});
  assert(current.issues.some((issue:any)=>issue.code==='DELIVERY_BATCH_NOT_CHECKED'&&issue.message===reason));
  assert.equal(current.status,'not_checked');
  assert.equal((await post('goal',{parentRunId:owner.id,status:'completed'})).statusCode,409);

  const next=await chat('只补查未检查项。');
  const {session:continued}=(await post('delivery/sessions',{parentRunId:next.id,requestKind:'user_review',reviewMode:'missing_only'})).json();
  assert(!continued.reviews.some((row:any)=>row.batchId===pure.id));
  const newPath=`delivery/sessions/${continued.id}`;
  const first:DeliveryBatch=continued.batches[0];
  const coverage={parentRunId:next.id,batchId:first.id};
  assert.equal((await post(newPath+'/observations',{...coverage,images:first.images})).statusCode,200);
  assert.equal((await post(newPath+'/reviews',{...coverage,results:decisions(first).filter(row=>row.itemId==='__goal__')})).statusCode,200);
  const observationOnly={parentRunId:next.id,batchId:pure.id};
  assert.equal((await post(newPath+'/observations',{...observationOnly,images:pure.images})).statusCode,200);
  assert.equal((await post(newPath+'/reviews',{...observationOnly,results:[],notCheckedReason:reason})).statusCode,400);
  assert.equal((await post(newPath+'/reviews',{...observationOnly,results:[]})).statusCode,200);
  assert.equal((await report()).status,'ready');
});

test('delivery routes require internal authentication',async t=>{
  const {app,task}=await setup(t,{produce:false});
  const path=`/internal/tasks/${task.id}/delivery`;
  for(const [method,suffix] of [['GET',''],['POST','/sessions'],['POST','/sessions/no/observations'],['POST','/sessions/no/reviews']] as const) {
    const response=await app.inject({method,url:path+suffix});
    assert.equal(response.statusCode,401,response.body);
  }
});

test('an omitted user correction invalidates an older review without changing the image scope',async t=>{
  const {app,task,owner,post,report,chat,message,raw,acceptance}=await setup(t);
  const start=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(start.statusCode,200,start.body);
  const {session}=start.json();
  const first:DeliveryBatch=session.batches[0];
  const base={parentRunId:owner.id,batchId:first.id};
  const path=`delivery/sessions/${session.id}`;
  assert.equal((await post(path+'/observations',{...base,images:first.images})).statusCode,200);
  const correction='请用红色鲜花，之前的绿色要求作废。';
  const newRun=await chat(correction);
  const corrected=(await app.store.getTask(task.id))!.messages.find(message=>message.runId===newRun.id)!;
  assert(!acceptance.sourceMessageIds.includes(corrected.id));
  assert.deepEqual((await report()).requirements,[{messageId:message.id,text:raw},{messageId:corrected.id,text:correction}]);
  const state=await report();
  assert.equal(state.scopeHash,session.scopeHash);
  assert.notEqual(state.requirementsHash,session.requirementsHash);
  assert.equal(state.session,undefined);
  assert.equal((await post(path+'/reviews',{...base,results:decisions(first)})).statusCode,409);
  const automatic=await post('delivery/sessions',{parentRunId:newRun.id,requestKind:'automatic'});
  assert.equal(automatic.statusCode,409,automatic.body);
  assert.equal(automatic.json().error.code,'DELIVERY_REQUIREMENTS_CHANGED');
  const explicit=await post('delivery/sessions',{parentRunId:newRun.id,requestKind:'user_review'});
  assert.equal(explicit.statusCode,200,explicit.body);
  assert.equal(explicit.json().session.requirementsHash,state.requirementsHash);
  assert.equal(explicit.json().session.attempt,2);
});

test('the raw requirement keeps an explicitly quoted older asset version',async t=>{
  const {app,task,chat,report,createExecution,makeOutput}=await setup(t);
  const baseline=await report();
  const rerun=await createExecution({nodeId:'rose',automatic:false});
  await makeOutput(rerun.id,'rose',2);
  await app.store.finishRun(rerun.id,'succeeded');
  const update=await chat('Please edit this exact image.',[{assetId:'asset-rose-1'}]);
  const message=(await app.store.getTask(task.id))!.messages.find(message=>message.runId===update.id)!;
  const current=await report();
  assert.deepEqual(current.requirements.at(-1),{messageId:message.id,text:message.text,
    contextRefs:[{assetId:'asset-rose-1',version:1,mimeType:'image/png'}]});
  assert.notEqual(current.requirementsHash,baseline.requirementsHash);
});

test('image planning cannot be erased to bypass completion before the first run',async t=>{
  const {app,task,owner,post}=await setup(t,{produce:false,contract:false});
  const changed=await post('commands',{commandId:'another-image',parentRunId:owner.id,expectedRevision:(await app.store.getTask(task.id))!.revision,
    operations:[{type:'add_node',node:image('extra')}]});
  assert.equal(changed.statusCode,200,changed.body);
  const done=await post('goal',{parentRunId:owner.id,plan:[],status:'completed'});
  assert.equal(done.statusCode,409,done.body);
  assert.equal(done.json().error.code,'DELIVERY_NOT_READY');
});

test('known image work cannot pass with a text-only acceptance contract',async t=>{
  const {app,owner,message,post,edit,createExecution}=await setup(t,{produce:false,contract:false});
  await edit([{type:'add_node',node:{id:'text',type:'llm',position:{x:0,y:0},data:{label:'Text',inputsValues:{prompt:{type:'constant',content:'text'}}}}}]);
  const run=await createExecution({automatic:false});
  await app.store.upsertNodeRun({id:'record-text',runId:run.id,taskId:run.taskId,nodeId:'text',nodeType:'llm',
    definitionVersion:1,status:'succeeded',inputs:{prompt:'text'},outputs:{text:'draft'},startedAt:'2026-12-01T00:00:01.000Z'});
  await app.store.finishRun(run.id,'succeeded');
  const saved=await post('goal',{parentRunId:owner.id,acceptance:{schemaVersion:1,revision:1,sourceMessageIds:[message.id],
    items:[{id:'summary',description:'Summary',role:'final',mediaType:'text',expectedCount:1,production:'independent',checks:[]}],
    bindings:[{itemId:'summary',nodeId:'text',output:'text'}]}});
  assert.equal(saved.statusCode,200,saved.body);
  const done=await post('goal',{parentRunId:owner.id,status:'deliverable'});
  assert.equal(done.statusCode,409,done.body);
});

test('an authored arbitrary structural claim never inherits a deterministic passed description',async t=>{
  const {owner,post,acceptance,chat,report,app,task}=await setup(t);
  const newer=await chat('Keep every image and the stated formats.');
  const source=(await app.store.getTask(task.id))!.messages.find(message=>message.runId===newer.id)!;
  const authored='The depicted rose is blue';
  const checks=[{id:'format',kind:'structural',rule:'media_type',description:authored}];
  const revised={...acceptance,revision:2,sourceMessageIds:[...acceptance.sourceMessageIds,source.id],
    items:acceptance.items.map(item=>item.id==='rose'?{...item,checks}:item)};
  assert.equal((await post('goal',{parentRunId:newer.id,acceptance:revised})).statusCode,200);
  const condition=(await report()).items.find((item:any)=>item.id==='rose').checks[0];
  assert.equal(condition.verdict,'passed');
  assert.notEqual(condition.description,authored);
});

test('a stopped goal can be continued by a new real chat without reusing passed authority',async t=>{
  const {app,task,owner,message,raw,post,chat,report,acceptance}=await setup(t);
  const started=await post('delivery/sessions',{parentRunId:owner.id,requestKind:'automatic'});
  assert.equal(started.statusCode,200,started.body);
  const {session}=started.json();
  for(const batch of session.batches as DeliveryBatch[]) {
    const path=`delivery/sessions/${session.id}`;
    const base={parentRunId:owner.id,batchId:batch.id};
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    assert.equal((await post(path+'/reviews',{...base,results:decisions(batch)})).statusCode,200);
  }
  assert.equal((await report()).status,'ready');
  await app.store.stopGoal(task.id);
  const next=await chat('Continue the review on the existing images.',undefined,owner.goalId);
  const latest=(await app.store.getTask(task.id))!.messages.find(message=>message.runId===next.id)!;
  assert.notEqual(next.goalId,owner.goalId);
  const updated={...acceptance,sourceMessageIds:[message.id,latest.id]};
  assert.equal((await post('goal',{parentRunId:next.id,acceptance:{...updated,sourceMessageIds:[latest.id]}})).statusCode,400);
  const linked=await post('goal',{parentRunId:next.id,continuedFromGoalId:owner.goalId,acceptance:updated});
  assert.equal(linked.statusCode,200,linked.body);
  assert.equal(linked.json().continuedFromGoalId,owner.goalId);
  const state=await report();
  assert.equal(state.status,'not_checked');
  assert.equal(state.session,undefined);
  assert.deepEqual(state.requirements,[{messageId:message.id,text:raw},{messageId:latest.id,text:latest.text}]);
  assert.equal((await report(`delivery?goalId=${owner.goalId}`)).session.id,session.id);
  assert.equal((await post('goal',{parentRunId:owner.id,status:'completed'})).statusCode,409);
});

test('an explicit historical query retains acceptance and review evidence after the canvas changes',async t=>{
  const {app,task,owner,post,chat,report,edit,acceptance}=await setup(t);
  const revisedOwner=await chat('Keep the same items and make the coverage requirement explicit.');
  const revisedSource=(await app.store.getTask(task.id))!.messages.at(-1)!;
  const updated={...acceptance,revision:2,sourceMessageIds:[...acceptance.sourceMessageIds,revisedSource.id]};
  assert.equal((await post('goal',{parentRunId:revisedOwner.id,acceptance:updated})).statusCode,200);
  const started=await post('delivery/sessions',{parentRunId:revisedOwner.id,requestKind:'user_review'});
  assert.equal(started.statusCode,200,started.body);
  const {session}=started.json();
  for(const batch of session.batches as DeliveryBatch[]) {
    const path=`delivery/sessions/${session.id}`;
    const base={parentRunId:revisedOwner.id,batchId:batch.id};
    assert.equal((await post(path+'/observations',{...base,images:batch.images})).statusCode,200);
    assert.equal((await post(path+'/reviews',{...base,results:decisions(batch)})).statusCode,200);
  }
  const reviewed=await report();
  assert.equal(reviewed.status,'ready');
  await app.store.stopGoal(task.id);
  const next=await chat('Continue with a revised rose.',undefined,owner.goalId);
  await edit([{type:'update_node',id:'rose',data:{inputsValues:{prompt:{type:'constant',content:'Revised rose'}}}}]);
  const historical=await report(`delivery?goalId=${owner.goalId}`);
  assert.notEqual(historical.scopeHash,reviewed.scopeHash);
  assert.equal(historical.session,undefined);
  assert.deepEqual(historical.acceptance,updated);
  assert.deepEqual(historical.acceptanceHistory,[acceptance]);
  assert.deepEqual(historical.history,[reviewed.session]);
  assert.equal(Object.hasOwn(historical.history[0],'requestKey'),false);
  const currentSource=(await app.store.getTask(task.id))!.messages.at(-1)!;
  const continued={...updated,revision:1,sourceMessageIds:[...updated.sourceMessageIds,currentSource.id]};
  const linked=await post('goal',{parentRunId:next.id,continuedFromGoalId:owner.goalId,acceptance:continued});
  assert.equal(linked.statusCode,200,linked.body);
  const current=await report();
  assert.equal(current.session,undefined);
  assert.equal(current.history,undefined);
  assert.equal((await app.store.workspace(task.id)).delivery?.history,undefined);
  assert.equal((await post('goal',{parentRunId:next.id,status:'completed'})).statusCode,409);
});
