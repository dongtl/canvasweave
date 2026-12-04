import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node,slot} from './helpers/canvas.js';

type Fixture=Awaited<ReturnType<typeof canvasFixture>>;
async function submit(f:Fixture,path:string,payload:unknown,language?:string,internal=false) {
  const response=await f.app.inject({method:'POST',url:`/${internal?'internal':'api'}/tasks/project${path}`,payload,
    headers:{...(language?{'accept-language':language}:{}),...(internal?{'x-internal-token':'canvas-test-token'}:{})}});
  assert.equal(response.statusCode,200,response.body);
  return response.json();
}

test('unparented manual execute, generate and export capture the header language in durable runs',async t=>{
  const f=await canvasFixture(t);
  for(const operation of ['execute','generate','export']) {
    const run=await submit(f,'/runs',{operation,scope:'node',nodeId:'other'},'en-US,en;q=0.9');
    assert.equal(run.parentRunId,undefined);
    assert.equal(run.locale,'en');
    assert.equal((await f.app.store.getSnapshot(run.id))!.run.locale,'en');
  }
  const chinese=await submit(f,'/runs',{operation:'export'},'en;q=0,zh-Hant;q=0.8');
  assert.equal(chinese.locale,'zh-CN');
  const legacy=await submit(f,'/runs',{operation:'export'});
  assert.equal(legacy.locale,undefined);
});

test('manual canvas operations capture language once and exact resends ignore a later UI language',async t=>{
  const f=await canvasFixture(t);
  const input={requestId:'manual-operation',expectedRevision:0,node:node('text','text.template'),run:true};
  const first=await submit(f,'/canvas-operations',input,'en');
  assert.equal(first.run.locale,'en');
  const retry=await submit(f,'/canvas-operations',input,'zh-CN');
  assert.deepEqual(retry,first);
  assert.equal((await f.app.store.getSnapshot(first.run.id))!.run.locale,'en');
  assert.equal((await f.app.store.listRuns('project')).length,2);
});

test('manual AI edits capture language without changing the edit prompt or retry identity',async t=>{
  const f=await canvasFixture(t);
  const prompt='Improve lighting; preserve the label 新年快乐';
  const input={requestId:'manual-edit',expectedRevision:0,baseAssetId:'one',prompt};
  const path='/canvas-images/'+encodeURIComponent(slot)+'/edit';
  const first=await submit(f,path,input,'en-GB');
  assert.equal(first.run.parentRunId,undefined);
  assert.equal(first.run.locale,'en');
  assert.deepEqual(await submit(f,path,input,'zh-CN'),first);
  const snapshot=await f.app.store.getSnapshot(first.run.id);
  assert.equal(snapshot!.run.locale,'en');
  assert.equal(snapshot!.task.graph.nodes.find(step=>step.id===first.nodeId)!.data.inputsValues!.prompt.content,prompt);
});

for(const language of ['en',undefined])test(`manual canvas updates and failed-item retries preserve ${language??'legacy unset'} language`,async t=>{
  const f=await canvasFixture(t);await f.select('replacement');
  const plan=await f.plan();
  const input={requestId:'manual-update',expectedRevision:1,contentId:slot,scopeHash:plan.scopeHash,nodeIds:['grid']};
  const first=await submit(f,'/canvas-updates',input,language);
  assert.equal(first.run.locale,language);
  assert.deepEqual(await submit(f,'/canvas-updates',input,'zh-CN'),first);
  await f.app.store.claimRun(first.run.id);
  await f.record(first.run.id,'grid','image.grid',{images:[f.ref('replacement'),f.ref('two',8)]},{},'failed');
  await f.app.store.finishRun(first.run.id,'failed','Fixture processing failure');
  const retryInput={requestId:'failed-items'};
  const path='/canvas-updates/'+first.run.id+'/retry';
  const retry=await submit(f,path,retryInput,language==='en'?'zh-CN':'en');
  assert.equal(retry.run.locale,language);
  assert.equal(retry.run.canvasAction.retryOf,first.run.id);
  assert.equal((await f.app.store.getSnapshot(retry.run.id))!.run.locale,language);
  assert.deepEqual(await submit(f,path,retryInput,'zh-CN'),retry);
});

test('internal canvas execution inherits the admitting chat rather than an HTTP presentation header',async t=>{
  const f=await canvasFixture(t);
  const parent=await f.app.store.admitChat('project',{requestId:'parent',message:'Keep original Chinese sources',locale:'en'});
  await f.app.store.claimRun(parent.run.id);
  const input={requestId:'internal-edit',parentRunId:parent.run.id,expectedRevision:1,baseAssetId:'one',prompt:'Keep 中文'};
  const result=await submit(f,'/canvas-images/'+encodeURIComponent(slot)+'/edit',input,'zh-CN',true);
  assert.equal(result.run.locale,'en');assert.equal(result.run.parentRunId,parent.run.id);
});
