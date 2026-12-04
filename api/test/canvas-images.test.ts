import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node,slot} from './helpers/canvas.js';

test('select and restore one image slot transactionally without changing original bytes or execution outputs',async t=>{
 const {app,call,select,png}=await canvasFixture(t);
 const initial=await call('GET','/canvas-images');
 const before=initial.images.find((image:any)=>image.id===slot);
 assert.equal(before.current.assetVersion,7);assert.equal(before.current.version,1);
 const selected=await select('replacement');assert.equal(selected.task.revision,1);
 assert.deepEqual(await select('replacement'),selected);
 const images=(await call('GET','')).canvasImages;
 assert.deepEqual(images,selected.images);
 const view=images.find((i:any)=>i.id===slot);
 assert.equal(view.current.version,2);assert.equal(view.current.assetVersion,undefined);
 assert.equal(images.find((i:any)=>i.nodeId==='src'&&i.index===1).current.assetId,'two');
 assert.deepEqual(view.pendingNodeIds.sort(),['final','grid']);
 assert.equal((await app.store.listNodeRuns('project')).find(n=>n.nodeId==='src')?.outputs?.description,'keep');
 assert.deepEqual((await app.inject('/api/assets/one/file')).rawPayload,png);
 const restored=await select('one','replacement',1,'restore');assert.deepEqual(restored.images.find((i:any)=>i.id===slot).pendingNodeIds,[]);
 assert.equal((await app.store.listRuns('project')).length,1);
});
test('invalid selections and changed idempotency payloads roll back without creating work',async t=>{
 const {app,call,select}=await canvasFixture(t);const route='/canvas-images/'+encodeURIComponent(slot)+'/select';
 for(const assetId of ['document','foreign'])await call('POST',route,{assetId,expectedCurrentAssetId:'one',expectedRevision:0,requestId:'invalid'},400);
 await call('POST',route,{assetId:'replacement',expectedCurrentAssetId:'stale',expectedRevision:0,requestId:'stale'},409);
 await select('replacement');await call('POST',route,{assetId:'two',expectedCurrentAssetId:'one',expectedRevision:0,requestId:'select'},409);
 assert.equal((await app.store.getTask('project'))?.revision,1);assert.equal((await app.store.listRuns('project')).length,1);
});
test('edit pins a historical true version and only selecting the resulting candidate changes current',async t=>{
 const {app,call,select,asset,record,ref}=await canvasFixture(t);await select('replacement');
 const request={requestId:'edit',expectedRevision:1,baseAssetId:'one',prompt:'改成蓝色'};
 const path='/canvas-images/'+encodeURIComponent(slot)+'/edit';
 const edit=await call('POST',path,request);assert.deepEqual(await call('POST',path,request),edit);
 const snap=await app.store.getSnapshot(edit.run.id);assert.deepEqual(edit.run.targetNodeIds,[edit.nodeId]);
 assert.equal(snap?.task.graph.nodes.at(-1)?.data.canvasRole,'candidate');
 assert.equal(snap?.task.graph.nodes.at(-1)?.data.inputsValues?.image.content.version,7);
 await asset('candidate','generated',edit.nodeId,1);await record(edit.run.id,edit.nodeId,'image.edit',{image:ref('one',7)},{images:[ref('candidate',1)]});
 const images=(await call('GET','/canvas-images')).images;const view=images.find((i:any)=>i.id===slot);
 assert.equal(view.current.assetId,'replacement');assert.equal(view.candidateCount,1);assert.equal(view.versions.at(-1).baseAssetId,'one');
 assert.ok(!images.some((i:any)=>i.nodeId===edit.nodeId));
 const selected=await select('candidate','replacement',(await app.store.getTask('project'))!.revision,'choose');
 assert.equal(selected.images.find((i:any)=>i.id===slot).candidateCount,0);
});
test('configured operations add atomically and direct runs have no unrelated goal',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.admitChat('project',{message:'旧目标',requestId:'old-chat'});
 const revision=(await app.store.getTask('project'))!.revision;
 const cfg={requestId:'op',expectedRevision:revision,expectedImages:[{contentId:slot,assetId:'one',version:7}],node:node('new','output',{value:{type:'ref',content:['src','images','0']}}),run:true};
 await call('POST','/canvas-operations',cfg,400);
 const added=await call('POST','/canvas-operations',{...cfg,edges:[{sourceNodeID:'src',targetNodeID:'new'}]});
 assert.equal(added.run.goalId,undefined);assert.deepEqual(added.run.targetNodeIds,['new']);
 const snap=await app.store.getSnapshot(added.run.id);assert.equal(snap?.reuseOutputs?.src.description,'keep');
 const saved=await call('POST','/canvas-operations',{requestId:'add',expectedRevision:added.task.revision,node:node('later','output'),run:false});
 assert.equal(saved.run,undefined);assert.ok(saved.task.graph.nodes.some((n:any)=>n.id==='later'));
});
test('missing bytes and forged true versions reject a replacement without persisting a selection',async t=>{
 const {app,files,call}=await canvasFixture(t);
 const url='/canvas-images/'+encodeURIComponent(slot)+'/select';
 const request={assetId:'one',expectedCurrentAssetId:'one',expectedRevision:0,requestId:'broken'};
 await call('POST',url,{...request,assetVersion:999},400);
 await files.remove('one');await call('POST',url,request,409);
 assert.equal((await app.store.getTask('project'))?.imageSelections,undefined);
});
test('internal canvas reads and mutations require current running parent authority and forbid review mutations',async t=>{
 const {app}=await canvasFixture(t);
 const base='/internal/tasks/project/canvas-images';
 const headers={'x-internal-token':'canvas-test-token'};
 assert.equal((await app.inject(base)).statusCode,401);
 assert.equal((await app.inject({url:base,headers})).statusCode,400);
 const {run}=await app.store.admitChat('project',{message:'读取图片',requestId:'parent'});
 const read=()=>app.inject({url:base+'?parentRunId='+run.id,headers});
 assert.equal((await read()).statusCode,409);await app.store.claimRun(run.id);assert.equal((await read()).statusCode,200);
 await app.store.createRun({...run,id:'review',status:'queued',deliveryReview:{mode:'full',sourceGoalId:run.goalId!,scopeHash:'review'}});
 await app.store.claimRun('review');assert.equal((await app.inject({url:base+'?parentRunId=review',headers})).statusCode,200);
 for(const kind of ['select','edit']){
  const response=await app.inject({method:'POST',url:base+'/'+encodeURIComponent(slot)+'/'+kind,headers,payload:{requestId:'denied',parentRunId:'review',expectedRevision:1}});
  assert.equal(response.statusCode,409);assert.equal(response.json().error.code,'REVIEW_ONLY');
 }
 await app.store.finishRun(run.id,'succeeded');assert.equal((await read()).statusCode,409);
});
test('ordinary scoped execution pins a selected ancestor and identifies only the forced image work',async t=>{
 const {app,select,ref}=await canvasFixture(t);await select('replacement');
 await app.store.createRun({id:'normal',status:'queued',taskId:'project',operation:'execute',scope:'node',nodeId:'grid',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),inputRevision:1});
 const snap=await app.store.getSnapshot('normal');
 assert.deepEqual(snap?.reuseOutputs?.src.images,[ref('replacement'),ref('two',8)]);
 assert.deepEqual(snap?.run.imageNodeIds,['grid']);
});
test('reported consumed image positions must exist and match both captured producer output and resolved inputs',async t=>{
 const {app,ref,select,record,call}=await canvasFixture(t);await select('replacement');
 const {run}=await call('POST','/canvas-operations',{requestId:'proof',expectedRevision:1,expectedImages:[{contentId:slot,assetId:'replacement'}],run:true,node:node('next','output',{value:{type:'ref',content:['src','images','0']}}),edges:[{sourceNodeID:'src',targetNodeID:'next'}]});
 const wrong=JSON.stringify(['src','not-an-output',0]);
 await assert.rejects(record(run.id,'next','output',{value:ref('replacement')},{value:'done'},'succeeded',{[wrong]:ref('replacement')}),/输入|来源/);
 await assert.rejects(record(run.id,'next','output',{value:ref('replacement')},{value:'done'},'succeeded',{[slot]:ref('two',8)}),/输入|来源/);
 const saved=await record(run.id,'next','output',{value:ref('replacement')},{value:'done'},'succeeded',{[slot]:ref('replacement')});
 assert.equal(saved.imageInputs?.[slot].assetId,'replacement');
});
test('delivery resolves selected inputs and preserves factual production at the original output slot',async t=>{
 const {app,select,record,call,ref}=await canvasFixture(t);await select('replacement');
 const {deliveryRecords}=await import('../src/acceptance.js');
 const {task,run}=await call('POST','/canvas-operations',{requestId:'verify',expectedRevision:1,expectedImages:[{contentId:slot,assetId:'replacement'}],run:true,node:node('next','output',{value:{type:'ref',content:['src','images','0']}}),edges:[{sourceNodeID:'src',targetNodeID:'next'}]});
 await record(run.id,'next','output',{value:ref('replacement')},{value:'ok'},'succeeded',{[slot]:ref('replacement')});
 const state=deliveryRecords(task,await app.store.listNodeRuns(task.id),await app.store.listAssets(task.id));
 assert.ok(state.isCurrent('next'));
 assert.deepEqual(state.currentAssets({itemId:'source',nodeId:'src',output:'images',indexes:[0]}).map(a=>a.id),['replacement']);
 assert.equal(state.outputMatchesSelection({itemId:'source',nodeId:'src',output:'images',indexes:[0]}),false);
 assert.equal(state.outputMatchesSelection({itemId:'untouched',nodeId:'src',output:'images',indexes:[1]}),true);
});
test('opaque URL content keys round-trip full supported node IDs and Unicode output names',async t=>{
 const {app,call,ref,record}=await canvasFixture(t);
 const id='图'.repeat(100),output='图片';
 const task=(await app.store.command('project',{expectedRevision:0,commandId:'unicode',operations:[{type:'add_node',node:node(id,'output')}]})).task;
 await app.store.createRun({id:'unicode',taskId:'project',operation:'execute',status:'queued',inputRevision:task.revision,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
 await record('unicode',id,'output',{value:ref('one',7)},{[output]:ref('one',7)});
 const key=JSON.stringify([id,output,0]);
 const result=await call('POST','/canvas-images/'+encodeURIComponent(key)+'/select',{expectedRevision:1,expectedCurrentAssetId:'one',assetId:'replacement',requestId:'unicode-select'});
 assert.equal(result.images.find((i:any)=>i.id===key).current.assetId,'replacement');
});




