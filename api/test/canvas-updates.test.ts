import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,slot} from './helpers/canvas.js';

test('plan uses actual dependencies and confirmed run pins ordered source outputs and rebinds only selected legacy constants',async t=>{
 const {app,call,select,plan,ref}=await canvasFixture(t);await select('replacement');
 const old=await plan();assert.deepEqual(old.items.map((i:any)=>i.nodeId),['grid','final']);
 assert.deepEqual(old.items[1].dependencies,['grid']);
 const payload={requestId:'update',expectedRevision:1,scopeHash:old.scopeHash,contentId:slot,nodeIds:['final']};
 await call('POST','/canvas-updates',payload,409);
 await app.store.command('project',{commandId:'layout',expectedRevision:1,operations:[{type:'update_node',id:'src',position:{x:100,y:90}}]});
 assert.equal((await plan()).scopeHash,old.scopeHash);
 const {run}=await call('POST','/canvas-updates',{...payload,nodeIds:['grid','final']});
 assert.deepEqual(run.targetNodeIds,['grid','final']);assert.equal(run.goalId,undefined);
 const snap=await app.store.getSnapshot(run.id);assert.deepEqual(snap?.reuseOutputs?.src,{images:[ref('replacement'),ref('two',8)],description:'keep'});
 assert.deepEqual(snap?.task.graph.nodes.find(n=>n.id==='grid')?.data.inputsValues?.images,{type:'collection',content:[
  {type:'ref',content:['src','images','0']},{type:'constant',content:ref('two',8)}]});
 const revision=(await app.store.getTask('project'))!.revision;
 await select('one','replacement',revision,'switch');assert.deepEqual((await app.store.getSnapshot(run.id))?.reuseOutputs,snap?.reuseOutputs);
 await call('POST','/canvas-updates',{...payload,requestId:'stale',expectedRevision:revision+1,nodeIds:['grid']},409);
});
test('partial failure retries only failed nodes from original snapshots and preserves a later explicit target choice',async t=>{
 const {app,call,select,plan,asset,record,ref}=await canvasFixture(t);await select('replacement');
 const p=await plan();const {run}=await call('POST','/canvas-updates',{requestId:'u',expectedRevision:1,contentId:slot,scopeHash:p.scopeHash,nodeIds:['grid','final']});
 await app.store.claimRun(run.id);
 const target=JSON.stringify(['grid','images',0]);const revision=(await app.store.getTask('project'))!.revision;
 await call('POST','/canvas-images/'+encodeURIComponent(target)+'/select',{assetId:'two',expectedCurrentAssetId:'grid-old',requestId:'later',expectedRevision:revision});
 await asset('grid-new','layout','grid',2);await record(run.id,'grid','image.grid',{images:[ref('replacement'),ref('two',8)]},{images:[ref('grid-new',2)]},'succeeded',{[slot]:ref('replacement')});
 await record(run.id,'final','output',{value:[ref('grid-new',2)]},{},'failed');await app.store.finishRun(run.id,'failed','最终输出失败');
 const view=(await call('GET','/canvas-images')).images.find((i:any)=>i.id===target);
 assert.equal(view.current.assetId,'two');assert.ok(view.versions.some((v:any)=>v.assetId==='grid-new'));
 await call('POST','/canvas-updates/'+run.id+'/retry',{requestId:'bad',nodeIds:['grid']},409);
 const {run:retry}=await call('POST','/canvas-updates/'+run.id+'/retry',{requestId:'retry'});
 assert.deepEqual(retry.targetNodeIds,['final']);assert.equal(retry.canvasAction.retryOf,run.id);
 const snap=await app.store.getSnapshot(retry.id);
 assert.deepEqual(snap?.reuseOutputs?.grid,{images:[ref('grid-new',2)]});
 assert.equal((snap?.reuseOutputs?.src.images as any[])[0].assetId,'replacement');
});
test('a later selection invalidates an earlier plan even when the same pixels are selected again',async t=>{
 const {select,plan}=await canvasFixture(t);
 await select('replacement');const first=await plan();
 await select('one','replacement',1,'undo');
 await select('replacement','one',2,'again');
 assert.notEqual((await plan()).scopeHash,first.scopeHash);
});
test('a successful update adopts the actual new result and rejects an unknown retry',async t=>{
 const {select,plan,call,app,asset,record,ref}=await canvasFixture(t);await select('replacement');
 const p=await plan();const {run}=await call('POST','/canvas-updates',{requestId:'u',expectedRevision:1,contentId:slot,scopeHash:p.scopeHash,nodeIds:['grid','final']});
 await app.store.claimRun(run.id);
 await asset('grid-new','layout','grid',2);
 await record(run.id,'grid','image.grid',{images:[ref('replacement'),ref('two',8)]},{images:[ref('grid-new',2)]},'succeeded',{[slot]:ref('replacement')});
 await record(run.id,'final','output',{value:[ref('grid-new',2)]},{},'unknown');await app.store.finishRun(run.id,'unknown','需要核实');
 await call('POST','/canvas-updates/'+run.id+'/retry',{requestId:'retry'},409);
 const view=(await call('GET','/canvas-images')).images.find((v:any)=>v.nodeId==='grid');
 assert.equal(view.current.assetId,'grid-new');assert.equal(view.current.version,2);
 assert.deepEqual(run.imageNodeIds,['grid']);
});
test('a legacy constant consumer of a pending intermediate is included even without an original data edge',async t=>{
 const {app,select,plan,call,ref,record}=await canvasFixture(t);
 await app.store.command('project',{commandId:'legacy',expectedRevision:0,operations:[
  {type:'update_node',id:'final',data:{inputsValues:{value:{type:'constant',content:ref('grid-old',1)}}}},
  {type:'set_edges',edges:[{sourceNodeID:'src',targetNodeID:'grid'},{sourceNodeID:'src',targetNodeID:'other'}]}]});
 await app.store.createRun({id:'saved',status:'queued',taskId:'project',operation:'execute',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),inputRevision:1});
 await record('saved','final','output',{value:ref('grid-old',1)},{value:'old'});
 await select('replacement','one',1);const p=await plan();assert.deepEqual(p.items.map((i:any)=>i.nodeId),['grid','final']);
 assert.deepEqual(p.items[1].dependencies,['grid']);
 const {run}=await call('POST','/canvas-updates',{requestId:'u',expectedRevision:2,contentId:slot,scopeHash:p.scopeHash,nodeIds:['grid','final']});
 const snap=await app.store.getSnapshot(run.id);
 assert.deepEqual(snap?.task.graph.nodes.find(n=>n.id==='final')?.data.inputsValues?.value,{type:'ref',content:['grid','images','0']});
 assert.ok(snap?.task.graph.edges.some(e=>e.sourceNodeID==='grid'&&e.targetNodeID==='final'));
});
test('actual inputs of a newer run do not make an older fully matching saved image obsolete after switching back',async t=>{
 const {app,select,plan,call,ref,record,asset}=await canvasFixture(t);
 await select('replacement');const p=await plan();
 const {run}=await call('POST','/canvas-updates',{requestId:'u',expectedRevision:1,contentId:slot,scopeHash:p.scopeHash,nodeIds:['grid']});
 await app.store.claimRun(run.id);await asset('grid-new','layout','grid',2);
 await record(run.id,'grid','image.grid',{images:[ref('replacement'),ref('two',8)]},{images:[ref('grid-new',2)]},'succeeded',{[slot]:ref('replacement')});await app.store.finishRun(run.id,'succeeded');
 const revision=(await app.store.getTask('project'))!.revision;
 const restored=await select('one','replacement',revision,'restore');
 assert.equal(restored.images.find((v:any)=>v.nodeId==='grid').current.assetId,'grid-old');
 assert.deepEqual((await plan()).items,[]);
});



