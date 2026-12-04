import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node,slot} from './helpers/canvas.js';
import {createApp} from '../src/app.js';
import {canvasState} from '../src/canvas-images.js';

const second=JSON.stringify(['src','images',1]);
async function later(f:Awaited<ReturnType<typeof canvasFixture>>,id:string) {
 const stamp=new Date().toISOString(),task=(await f.app.store.getTask('project'))!;
 await f.app.store.createRun({id,taskId:task.id,status:'queued',operation:'execute',inputRevision:task.revision,createdAt:stamp,updatedAt:stamp});
}
test('operation atomically checks every previewed position, order and true asset version even when the task revision is unchanged',async t=>{
 const f=await canvasFixture(t);
 await later(f,'later');await f.record('later','src','image.generate',{}, {images:[f.ref('two',8),f.ref('two',8)]});
 const expectedImages=[{contentId:second,assetId:'two',version:8},{contentId:slot,assetId:'two',version:8}];
 const n=node('ordered','output',{value:{type:'collection',content:[{type:'ref',content:['src','images','01']},{type:'ref',content:['src','images']}]}});
 const request={requestId:'confirmed',node:n,edges:[{sourceNodeID:'src',targetNodeID:n.id}],expectedRevision:0,run:true};
 const runs=(await f.app.store.listRuns('project')).length;
 for(const previous of [undefined,[],expectedImages.slice(0,1),[...expectedImages].reverse(),[expectedImages[0],{contentId:slot,assetId:'one',version:7}],[expectedImages[0],{...expectedImages[1],version:1}]]){
  const rejected=await f.call('POST','/canvas-operations',{...request,expectedImages:previous},409);
  assert.equal(rejected.error.code,'CANVAS_PREVIEW_CHANGED');
  const task=(await f.app.store.getTask('project'))!;assert.equal(task.revision,0);assert.ok(!task.graph.nodes.some(x=>x.id===n.id));
  assert.equal((await f.app.store.listRuns('project')).length,runs);
 }
 const confirmed={...request,expectedImages},created=await f.call('POST','/canvas-operations',confirmed);
 const snap=await f.app.store.getSnapshot(created.run.id);assert.deepEqual(snap?.reuseOutputs?.src.images,[f.ref('two',8),f.ref('two',8)]);
 await later(f,'newer');await f.record('newer','src','image.generate',{}, {images:[f.ref('one',7),f.ref('two',8)]});
 assert.deepEqual(await f.call('POST','/canvas-operations',confirmed),created);
 const saved=await f.call('POST','/canvas-operations',{...request,requestId:'relative',node:{...n,id:'relative'},edges:[{sourceNodeID:'src',targetNodeID:'relative'}],run:false,expectedRevision:1});
 assert.equal(saved.run,undefined);
});
test('a retained candidate keeps V2 through a new ordinary current output, restart and selection',async t=>{
 const f=await canvasFixture(t);
 const edit=await f.call('POST','/canvas-images/'+encodeURIComponent(slot)+'/edit',{requestId:'keep',expectedRevision:0,baseAssetId:'one',prompt:'edit'});
 await f.asset('candidate','generated',edit.nodeId,31);await f.record(edit.run.id,edit.nodeId,'image.edit',{image:f.ref('one',7)},{images:[f.ref('candidate',31)]});
 const read=async()=> (await f.call('GET','/canvas-images')).images.find((i:any)=>i.id===slot);
 assert.equal((await read()).versions.find((v:any)=>v.candidate).version,2);
 await later(f,'regenerate');await f.asset('new','generated','src',9);
 await f.record('regenerate','src','image.generate',{}, {images:[f.ref('new',9),f.ref('two',8)]});
 const view=await read();assert.equal(view.current.assetId,'new');
 assert.deepEqual(view.versions.map((v:any)=>[v.assetId,v.version,v.assetVersion]),[['one',1,7],['candidate',2,31],['new',3,9]]);
 const task=(await f.app.store.getTask('project'))!,assets=await f.app.store.listAssets('project');
 const records=await f.app.store.listNodeRuns('project'),runs=await f.app.store.listRuns('project');
 const legacy=canvasState(task,assets,records,runs).images.find(i=>i.id===slot)!;
 assert.deepEqual(legacy.versions,view.versions,'pre-upgrade records interleave candidates by first appearance');
 const prior=structuredClone(task);
 prior.imageSelections={[slot]:{baseline:f.ref('one',7),current:f.ref('one',7),selectionRevision:1,
   history:view.versions.filter((v:any)=>v.assetId!=='new').map((v:any)=>({...v,version:v.assetId==='candidate'?6:v.version}))}};
 assert.deepEqual(canvasState(prior,assets,records,runs).images.find(i=>i.id===slot)!.versions.map(v=>v.version),[1,6,7]);
 const again=await createApp({databasePath:f.databasePath,fileStore:f.files,workerEnabled:false});
 try{assert.deepEqual((await again.inject('/api/tasks/project/canvas-images')).json().images.find((i:any)=>i.id===slot),view);}finally{await again.close();}
 await f.select('candidate','new',1,'adopt');assert.equal((await read()).current.version,2);
 const canvasContext=[{contentId:slot,assetId:'candidate',version:31}],contextRefs=[f.ref('candidate',31)];
 const {run}=await f.call('POST','/chat',{requestId:'historical-chat',message:'  保留原话  ',nodeIds:['src'],contextRefs,canvasContext});
 const stored=canvasContext.map(item=>({...item,mimeType:'image/png'}));
 assert.deepEqual(run.canvasContext,stored);const message=(await f.app.store.getTask('project'))!.messages.find(m=>m.runId===run.id)!;
 assert.deepEqual(message.canvasContext,stored);assert.equal(message.text,'  保留原话  ');
});
test('a formerly successful paid update behind a now closed gate is blocked with zero cost',async t=>{
 const f=await canvasFixture(t),gate=node('gate','condition',{value:{type:'constant',content:true}});
 const edit=node('paid','image.edit',{image:{type:'ref',content:['src','images','0']},prompt:{type:'constant',content:'test'}});
 const join=node('join','output',{value:{type:'ref',content:['src','images','0']}});
 await f.app.store.command('project',{commandId:'setup',expectedRevision:0,operations:[{type:'add_node',node:gate},{type:'add_node',node:edit},{type:'add_node',node:join},
 {type:'set_edges',edges:[...f.task.graph.edges,{sourceNodeID:'src',targetNodeID:'gate'},{sourceNodeID:'gate',sourcePortID:'true',targetNodeID:'paid'},{sourceNodeID:'gate',sourcePortID:'true',targetNodeID:'join'},{sourceNodeID:'src',targetNodeID:'join'}]}]});
 await later(f,'open');await f.record('open','gate','condition',{value:true},{value:true});
 await f.record('open','join','output',{value:f.ref('one',7)},{value:'ok'});
 await f.record('open','paid','image.edit',{image:f.ref('one',7),prompt:'test'},{images:[f.ref('grid-old',1)]});
 await f.app.store.command('project',{commandId:'close',expectedRevision:1,operations:[{type:'bind_input',id:'gate',inputName:'value',value:{type:'constant',content:false}}]});
 await f.select('replacement','one',2);const plan=await f.plan();const paid=plan.items.find((i:any)=>i.nodeId==='paid');
 assert.match(paid.blockedReason??'',/分支/);assert.equal(paid.modelCalls,0);assert.equal(paid.localTasks,0);assert.deepEqual(paid.dependencies,[]);
 const active=plan.items.find((i:any)=>i.nodeId==='join');assert.equal(active.blockedReason,undefined);assert.deepEqual(active.dependencies,[]);
 assert.ok(!plan.items.some((i:any)=>i.nodeId==='gate'));
 const rejected=await f.call('POST','/canvas-updates',{requestId:'closed',expectedRevision:3,contentId:slot,scopeHash:plan.scopeHash,nodeIds:['paid']},409);
 assert.equal(rejected.error.code,'INVALID_UPDATE_SCOPE');
});
