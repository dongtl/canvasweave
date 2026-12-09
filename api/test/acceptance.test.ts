import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';

const image = (id: string, count = 1, inputsValues = {prompt:{type:'constant',content:id}}) => ({
  id,type:'image.generate',position:{x:0,y:0},data:{label:id,config:{count},inputsValues}
});
const binding = (itemId: string, nodeId = itemId, indexes?: number[]) => ({
  itemId,nodeId,output:'images',...(indexes ? {indexes} : {})
});
const item = (id: string, production = 'independent', expectedCount = 1) => ({
  id,description:id,role:'final',mediaType:'image',production,expectedCount,
  checks:[{id:'looks-correct',kind:'visual',description:'Contains the requested subject'}]
});

async function setup(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'acceptance-'));
  const app = await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task = (await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'initial task'}})).json();
  const chat = async (message: string) => {
    const response = await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message}});
    assert.equal(response.statusCode,200,response.body);
    const run = response.json().run;
    assert(await app.store.claimRun(run.id));
    return run;
  };
  const run = await chat('raw user requirement');
  const msg = (await app.store.getTask(task.id))!.messages.find(message=>message.runId===run.id && message.role==='user')!;
  const post = (path:string,payload:unknown) => app.inject({method:'POST',url:`/internal/tasks/${task.id}/${path}`,headers:{'x-internal-token':'local'},payload});
  const graph = async (...nodes: ReturnType<typeof image>[]) => {
    const old = (await app.store.getTask(task.id))!;
    const response = await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{
      expectedRevision:old.revision,operations:nodes.map(node=>({type:'add_node',node}))
    }});
    assert.equal(response.statusCode,200,response.body);
    return response.json().revision as number;
  };
  const contract = (items: unknown[],bindings: unknown[],sourceMessageIds=[msg.id],revision=1) =>
    ({schemaVersion:1,revision,sourceMessageIds,items,bindings});
  return {app,task,run,msg,chat,post,graph,contract};
}

test('two independent items cannot use indexes of the same count=2 generation',async t=>{
  const {run,graph,post,contract}=await setup(t);
  await graph(image('shared',2));
  const response=await post('goal',{parentRunId:run.id,acceptance:contract(
    [item('rose'),item('lily')],[binding('rose','shared',[0]),binding('lily','shared',[1])]
  )});
  assert.equal(response.statusCode,400,response.body);
  assert.equal(response.json().error.code,'INVALID_ACCEPTANCE');
  assert.deepEqual(response.json().error.details?.fieldErrors.map(({path,code}: {path:string,code:string})=>({path,code})),
    [{path:'acceptance.bindings[0].nodeId',code:'independent_binding'}]);
});

test('acceptance syntax errors identify the field and keep submitted values private',async t=>{
  const {run,post,contract}=await setup(t);
  const privateValue='private-value-8c16d8';
  const valid=contract([item('rose')],[binding('rose')]);
  for(const [acceptance,path,code] of [
    [contract([{...item('rose'),mediaType:`image/${privateValue}`}],[]),'acceptance.items[0].mediaType','invalid_media_type'],
    [{...valid,sourceMessageIds:[`source/${privateValue}`]},'acceptance.sourceMessageIds[0]','invalid_id'],
    [contract([{...item('rose'),expectedCount:Number.MAX_SAFE_INTEGER+1}],[]),'acceptance.items[0].expectedCount','positive_integer_required'],
    [contract([{...item('rose'),checks:[{id:'scope',description:'Check',kind:'visual',scope:privateValue}]}],[]),
      'acceptance.items[0].checks[0].scope','invalid_scope'],
    [contract([item('rose')],[{...binding('rose'),indexes:[-1]}]),'acceptance.bindings[0].indexes[0]','nonnegative_integer_required']
  ] as const) {
    const response=await post('goal',{parentRunId:run.id,acceptance});
    assert.equal(response.statusCode,400,response.body);
    const {error}=response.json();
    assert.equal(error.code,'INVALID_ACCEPTANCE');
    const issue=error.details?.fieldErrors[0];
    assert(issue,'The response must identify the invalid acceptance field');
    assert.deepEqual({path:issue.path,code:issue.code},{path,code});
    assert.equal(typeof issue.message,'string');
    assert(!response.body.includes(privateValue),response.body);
    if(path.endsWith('.mediaType')) assert.match(issue.message,/\bimage\b.*MIME/);
  }
});

test('acceptance diagnostics preserve input dependency checks and hide delivery IDs',async t=>{
  const {run,post,contract}=await setup(t);
  const privateId='private-delivery-id-1';
  const coverage={id:'coverage',description:'Source coverage',kind:'structural',rule:'reference_coverage'};
  for(const [items,path,code] of [
    [[{...item(privateId),checks:[coverage]}],'acceptance.items[0].inputItemIds','coverage_inputs_required'],
    [[{...item('rose'),inputItemIds:[privateId]}],'acceptance.items[0].inputItemIds[0]','unknown_item'],
    [[{...item(privateId),inputItemIds:[privateId]}],'acceptance.items[0].inputItemIds[0]','cyclic_dependency']
  ] as const) {
    const response=await post('goal',{parentRunId:run.id,acceptance:contract([...items],[])});
    assert.equal(response.statusCode,400,response.body);
    const {error}=response.json();
    assert.equal(error.code,'INVALID_ACCEPTANCE');
    assert.deepEqual(error.details?.fieldErrors.map((issue: {path:string,code:string})=>({path:issue.path,code:issue.code})),[{path,code}]);
    assert(!response.body.includes(privateId),response.body);
  }
});

test('acceptance permits a custom category ID where no known node output type conflicts',async t=>{
  const {run,post,graph,contract}=await setup(t);
  await graph(image('rose'));
  const custom={...item('rose'),mediaType:'custom.document-v1'};
  const response=await post('goal',{parentRunId:run.id,acceptance:contract([custom],[binding('rose')])});
  assert.equal(response.statusCode,400,response.body);
  const issue=response.json().error.details?.fieldErrors[0];
  assert(issue,'The response must identify the category that conflicts with the binding');
  assert.deepEqual({path:issue.path,code:issue.code},
    {path:'acceptance.items[0].mediaType',code:'binding_category_mismatch'});
  const save=await post('goal',{parentRunId:run.id,acceptance:contract([custom],[])});
  assert.equal(save.statusCode,200,save.body);
  assert.equal(save.json().acceptance.items[0].mediaType,'custom.document-v1');
});

for(const production of ['independent','batch']) test(`an accepted ${production} graph admits scoped image execution and captures server origin`,async t=>{
  const {app,run,graph,post,contract}=await setup(t);
  const revision=await graph(image('rose',production==='batch'?2:1));
  const accepted=contract(
    [item('rose',production,production==='batch'?2:1),item('later')],[binding('rose')]
  );
  const save=await post('goal',{parentRunId:run.id,acceptance:accepted});
  assert.equal(save.statusCode,200,save.body);
  assert.deepEqual(save.json().acceptance,accepted);
  const result=await post('runs',{parentRunId:run.id,requestId:'admit',expectedRevision:revision,scope:'node',nodeId:'rose',admission:{source:'human'}});
  assert.equal(result.statusCode,200,result.body);
  assert.equal((await app.store.getSnapshot(result.json().run.id))?.admission?.source,'agent');
});

test('agent image admission requires the contract while the manual endpoint keeps legacy execution',async t=>{
  const {app,task,run,post,graph}=await setup(t);
  const revision=await graph(image('rose'));
  const payload={parentRunId:run.id,requestId:'admit',expectedRevision:revision,scope:'node',nodeId:'rose',admission:{source:'human'}};
  const automatic=await post('runs',payload);
  assert.equal(automatic.statusCode,409,automatic.body);
  assert.equal(automatic.json().error.code,'ACCEPTANCE_REQUIRED');
  const manual=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{...payload,operation:'execute',admission:{source:'agent'}}});
  assert.equal(manual.statusCode,200,manual.body);
  const snapshot=await app.store.getSnapshot(manual.json().id);
  assert.equal(snapshot?.run.parentRunId,run.id);
  assert.equal(snapshot?.admission?.source,'human');
});

test('the raw requirement and real goal chat message remain authoritative',async t=>{
  const {app,task,run,msg,post,contract}=await setup(t);
  const rewrite=await post('goal',{parentRunId:run.id,requirement:'replacement'});
  assert.equal(rewrite.statusCode,409,rewrite.body);
  assert.equal(rewrite.json().error.code,'GOAL_REQUIREMENT_IMMUTABLE');
  const foreign=await post('goal',{parentRunId:run.id,acceptance:contract([item('rose')],[],['foreign'])});
  assert.equal(foreign.statusCode,400,foreign.body);
  const source=foreign.json().error.details?.fieldErrors[0];
  assert(source,'The response must identify the invalid source');
  assert.deepEqual({path:source.path,code:source.code},{path:'acceptance.sourceMessageIds[0]',code:'unauthorized_source'});
  assert(!foreign.body.includes('foreign'),foreign.body);
  const save=await post('goal',{parentRunId:run.id,requirement:'raw user requirement',acceptance:contract([item('rose')],[])});
  assert.equal(save.statusCode,200,save.body);
  assert.deepEqual(save.json().acceptance.sourceMessageIds,[msg.id]);
  assert.equal((await app.store.workspace(task.id)).goal?.requirement,'raw user requirement');
});

test('structural descriptions require a supported deterministic rule',async t=>{
  const {run,post,contract}=await setup(t);
  const response=await post('goal',{parentRunId:run.id,acceptance:contract([
    {...item('rose'),checks:[{id:'the-color',kind:'structural',description:'The rose is red',rule:'color'}]}
  ],[])});
  assert.equal(response.statusCode,400,response.body);
});

test('visual scope is limited to output and sources and belongs only to visual checks',async t=>{
  const {run,post,contract}=await setup(t);
  for(const check of [
    {id:'unknown-scope',kind:'visual',description:'The requested subject',scope:'all'},
    {id:'scope-on-structural',kind:'structural',description:'Image',rule:'media_type',scope:'output'}
  ]) {
    const result=await post('goal',{parentRunId:run.id,acceptance:contract([{...item('rose'),checks:[check]}],[])});
    assert.equal(result.statusCode,400,result.body);
  }
});

test('a resume cannot weaken a frozen acceptance contract',async t=>{
  const {app,task,run,post,graph,contract}=await setup(t);
  const revision=await graph(image('rose'));
  assert.equal((await post('goal',{parentRunId:run.id,acceptance:contract([item('rose'),item('lily')],[binding('rose')])})).statusCode,200);
  const execution=(await post('runs',{parentRunId:run.id,requestId:'start',expectedRevision:revision,scope:'node',nodeId:'rose'})).json().run;
  assert(await app.store.claimRun(execution.id));
  await app.store.finishRun(run.id,'succeeded');
  await app.store.finishRun(execution.id,'succeeded');
  const resume=(await app.store.listRuns(task.id)).find(candidate=>candidate.operation==='resume')!;
  assert(await app.store.claimRun(resume.id));
  const denied=await post('goal',{parentRunId:resume.id,acceptance:contract([item('rose')],[binding('rose')],undefined,2)});
  assert.equal(denied.statusCode,409,denied.body);
});
