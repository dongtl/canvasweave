import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node,slot} from './helpers/canvas.js';
import {deliveryRecords} from '../src/acceptance.js';
import type {GraphOperation,WorkflowNode} from '../src/contracts.js';

type Fixture=Awaited<ReturnType<typeof canvasFixture>>;
const constant=(content:unknown)=>({type:'constant' as const,content});
const ref=(...content:string[])=>({type:'ref' as const,content});
const edge=(sourceNodeID:string,targetNodeID:string,sourcePortID?:string)=>({sourceNodeID,targetNodeID,sourcePortID});
async function change(f:Fixture,operations:GraphOperation[]){
 const task=(await f.app.store.getTask('project'))!;
 return f.app.store.command('project',{commandId:crypto.randomUUID(),expectedRevision:task.revision,operations});
}
async function begin(f:Fixture,id:string){
 const task=(await f.app.store.getTask('project'))!,stamp=new Date().toISOString();
 await f.app.store.createRun({id,taskId:task.id,operation:'execute',status:'queued',scope:'all',inputRevision:task.revision,createdAt:stamp,updatedAt:stamp});
}
const picture=(source:string,output:string,index:number,assetId:string,version:number)=>({contentId:JSON.stringify([source,output,index]),assetId,version});
async function submit(f:Fixture,n:WorkflowNode,from:string,port?:string,status=200,expectedImages:ReturnType<typeof picture>[]=[]){
 const task=(await f.app.store.getTask('project'))!;
 return f.call('POST','/canvas-operations',{requestId:'run-'+n.id,expectedRevision:task.revision,node:n,edges:[edge(from,n.id,port)],run:true,expectedImages},status);
}
test('a direct condition changed to false and the same gate above a reused producer pin the current false fact',async t=>{
 const f=await canvasFixture(t);
 await change(f,[{type:'add_node',node:node('gate','condition',{value:constant(true)})},{type:'add_node',node:node('bridge','output',{value:constant('ok')})},
  {type:'set_edges',edges:[...f.task.graph.edges,edge('gate','bridge','true')]}]);
 await begin(f,'open');await f.record('open','gate','condition',{value:true},{value:true});await f.record('open','bridge','output',{value:'ok'},{value:'ok'});
 await change(f,[{type:'bind_input',id:'gate',inputName:'value',value:constant(false)}]);
 for(const [source,port] of [['gate','true'],['bridge',undefined]]){
  const result=await submit(f,node('paid-'+source,'image.edit',{image:constant(f.ref('one',7)),prompt:constant('test')}),source!,port);
  const saved=(await f.app.store.getSnapshot(result.run.id))!;
  assert.deepEqual(saved.reuseOutputs?.gate,{value:false});
 }
 await begin(f,'closed');await f.record('closed','gate','condition',{value:false},{value:false});await f.record('closed','bridge','output',{},{},'skipped');
 await submit(f,node('after-skipped','image.edit',{image:constant(f.ref('one',7)),prompt:constant('test')}),'bridge',undefined,409);
});
for(const readsInactive of [false,true])test(readsInactive?'an active join rejects actual data from an inactive parent despite an older success':'an active join uses its reachable input and needs no saved output from inactive control-only paid parents',async t=>{
 const f=await canvasFixture(t);
 const gate=node('split','condition',{value:constant(true)});
 const hidden=node('hidden','image.generate',{prompt:constant('test')});
 const never=node('never','image.generate');
 const right=node('right','output',{value:constant(f.ref('two',8))});
 await change(f,[...[gate,hidden,never,right].map(node=>({type:'add_node' as const,node})),{type:'set_edges',edges:[...f.task.graph.edges,
  edge('split','hidden','true'),edge('split','never','true'),edge('split','right','false')]}]);
 await begin(f,'before');await f.asset('hidden-image','generated','hidden',1);
 await f.record('before','hidden','image.generate',{prompt:'test'},{images:[f.ref('hidden-image',1)]});
 await change(f,[{type:'bind_input',id:'split',inputName:'value',value:constant(false)}]);
 await begin(f,'after');await f.record('after','right','output',{value:f.ref('two',8)},{value:f.ref('two',8)});
 // Even a valid older success must not supply data to the active join from a closed branch.
 const operation=(id:string,binding:any)=>({requestId:id,expectedRevision:2,run:true,node:node(id,'image.edit',{image:binding,prompt:constant('test')}),
  edges:[edge('hidden',id),edge('right',id)]});
 if(readsInactive){
  await f.call('POST','/canvas-operations',{...operation('invalid-read',ref('hidden','images','0')),expectedImages:[picture('hidden','images',0,'hidden-image',1)]},409);
  assert.ok(!(await f.app.store.getTask('project'))!.graph.nodes.some(n=>n.id==='invalid-read'));
  return;
 }
 await f.record('after','hidden','image.generate',{},{},'skipped');
 const input=operation('join',ref('right','value'));input.edges.push(edge('never','join'));
 const {run}=await f.call('POST','/canvas-operations',{...input,expectedImages:[picture('right','value',0,'two',8)]});
 const snap=(await f.app.store.getSnapshot(run.id))!;
 assert.deepEqual(snap.reuseOutputs,{split:{value:false},right:{value:f.ref('two',8)}});
 assert.deepEqual(run.targetNodeIds,['join']);
 assert.ok(!snap.task.graph.nodes.some(n=>n.id==='invalid-read'));
 await f.app.store.claimRun(run.id);await f.asset('join-image','generated','join',1);
 await f.record(run.id,'join','image.edit',{image:f.ref('two',8),prompt:'test'},{images:[f.ref('join-image',1)]});
 await f.app.store.finishRun(run.id,'succeeded');
 const rightKey=JSON.stringify(['right','value',0]);
 await f.call('POST','/canvas-images/'+encodeURIComponent(rightKey)+'/select',{requestId:'select-active',expectedRevision:3,expectedCurrentAssetId:'two',assetId:'replacement'});
 const plan=(await f.call('GET','/canvas-updates?contentId='+encodeURIComponent(rightKey))).plan;
 assert.deepEqual(plan.items.map((i:any)=>i.nodeId),['join']);assert.deepEqual(plan.items[0].dependencies,[]);

});
test('literal template placeholders can stand alone or accompany real selectors in configuration, inputs and update plans',async t=>{
 const f=await canvasFixture(t);
 const literal=node('literal','text.template');literal.data.config={template:'请保留 {{name}}'};
 const simple=await f.call('POST','/canvas-operations',{requestId:'literal',expectedRevision:0,run:true,node:literal});
 assert.deepEqual((await f.app.store.getSnapshot(simple.run.id))?.reuseOutputs,{});
 for(const [id,config] of [['mixed-cfg',true],['mixed-input',false]] as const){
  const template='{{name}} {{src.images.0.assetId}}';
  const target=node(id,config?'text.template':'output',config?{}:{value:{type:'template',content:template}});
  if(config)target.data.config={template};
  const {run}=await submit(f,target,'src',undefined,200,[picture('src','images',0,'one',7)]);
  const snap=(await f.app.store.getSnapshot(run.id))!;
  assert.deepEqual(Object.keys(snap.reuseOutputs!),['src']);
  const resolved='{{name}} one';
  await f.app.store.upsertNodeRun({id:'record-'+id,taskId:'project',runId:run.id,nodeId:id,nodeType:target.type,definitionVersion:1,
   status:'succeeded',startedAt:new Date().toISOString(),inputs:config?{}:{value:resolved},config:config?{template:resolved}:{},outputs:{[config?'text':'value']:resolved}});
  await f.app.store.claimRun(run.id);await f.app.store.finishRun(run.id,'succeeded');
 }
 await f.select('replacement','one',3);
 const plan=await f.plan(),ids=plan.items.map((item:any)=>item.nodeId);
 assert.ok(ids.includes('mixed-cfg')&&ids.includes('mixed-input'));assert.ok(!ids.includes('literal')&&!ids.includes('name'));
});
test('every explicit reference behind a pinned producer is admitted, including ordered members and both kinds of template',async t=>{
 const f=await canvasFixture(t);
 for(const [kind,bindings,config] of [
  ['ref',{value:ref('src','images','0')},{}],
  ['collection',{value:{type:'collection',content:[ref('src','images','1'),ref('grid','images','0')]}},{}],
  ['template',{value:{type:'template',content:'{{src.images.0.assetId}}'}},{}],
  ['config',{}, {template:'{{src.images.1.assetId}}'}],
 ] as const){
  const n=node('read-'+kind,'output',bindings as any);n.data.config=config;
  const expected=kind==='collection'?[picture('src','images',1,'two',8),picture('grid','images',0,'grid-old',1)]
    :kind==='config'?[picture('src','images',1,'two',8)]:[picture('src','images',0,'one',7)];
  const r=await submit(f,n,'grid',undefined,200,expected);const saved=(await f.app.store.getSnapshot(r.run.id))!;
  assert.deepEqual(saved.reuseOutputs?.src.images,[f.ref('one',7),f.ref('two',8)],kind);
 }
});
test('mixed unique and ambiguous constant members require explicit binding before admission',async t=>{
 const f=await canvasFixture(t);await begin(f,'alias');
 await f.record('alias','src','image.generate',{}, {images:[f.ref('one',7),f.ref('two',8),f.ref('one',7)]});
 await f.select('replacement');const p=await f.plan();
 const grid=p.items.find((i:any)=>i.nodeId==='grid');assert.ok(grid.blockedReason);
 await f.call('POST','/canvas-updates',{requestId:'ambiguous',expectedRevision:1,contentId:slot,scopeHash:p.scopeHash,nodeIds:['grid']},409);
});
test('restoring a prior image restores two dependent results in order and acceptance uses each matching actual record',async t=>{
 const f=await canvasFixture(t);await change(f,[
  {type:'add_node',node:node('third','image.layout',{image:ref('grid','images','0')})},
  {type:'set_edges',edges:[...f.task.graph.edges,edge('grid','third')]}]);
 await begin(f,'old');await f.asset('third-old','layout','third',1);
 await f.record('old','third','image.layout',{image:f.ref('grid-old',1)},{images:[f.ref('third-old',1)]});
 await f.select('replacement','one',1);const p=await f.plan();
 const {run}=await f.call('POST','/canvas-updates',{requestId:'generation',contentId:slot,expectedRevision:2,scopeHash:p.scopeHash,nodeIds:['grid','third']});
 await f.asset('grid-new','layout','grid',2);await f.asset('third-new','layout','third',2);
 await f.record(run.id,'grid','image.grid',{images:[f.ref('replacement'),f.ref('two',8)]},{images:[f.ref('grid-new',2)]},'succeeded',{[slot]:f.ref('replacement')});
 const gridKey=JSON.stringify(['grid','images',0]);
 await f.record(run.id,'third','image.layout',{image:f.ref('grid-new',2)},{images:[f.ref('third-new',2)]},'succeeded',{[gridKey]:f.ref('grid-new',2)});
 const restored=await f.select('one','replacement',(await f.app.store.getTask('project'))!.revision,'restore');
 assert.equal(restored.images.find((v:any)=>v.nodeId==='grid').current.assetId,'grid-old');
 assert.equal(restored.images.find((v:any)=>v.nodeId==='third').current.assetId,'third-old');
 const evidence=deliveryRecords(restored.task,await f.app.store.listNodeRuns('project'),await f.app.store.listAssets('project'));
 assert.equal(evidence.byNode.get('grid')?.runId,'initial');assert.equal(evidence.byNode.get('third')?.runId,'old');
 assert.ok(evidence.isCurrent('grid'));assert.ok(evidence.isCurrent('third'));
});
test('selected picture disappearing from an output never translates a later non-image object to that image',async t=>{
 const f=await canvasFixture(t);await f.select('replacement');await begin(f,'changed');
 await f.record('changed','src','image.generate',{}, {images:[{message:'text only'},f.ref('two',8)]});
 const snap=await f.call('GET','');assert.ok(!snap.canvasImages.some((v:any)=>v.id===slot));
 const evidence=deliveryRecords(snap.task,snap.nodeRuns,snap.assets);
 const binding={nodeId:'src',itemId:'x',output:'images',indexes:[0]};
 assert.deepEqual(evidence.currentAssets(binding),[]);
});
test('template and scalar reference consumers compare the field at the addressed slot only',async t=>{
 const f=await canvasFixture(t);const nodes=[0,1].flatMap(i=>{
  const text=node('template-'+i,'text.template');text.data.config={template:'{{src.images.'+i+'.assetId}}'};
  return [text,node('scalar-'+i,'output',{value:ref('src','images',String(i),'assetId')})];
 });
 await change(f,[...nodes.map(n=>({type:'add_node' as const,node:n})),{type:'set_edges',edges:[...f.task.graph.edges,...nodes.map(n=>edge('src',n.id))]}]);
 await begin(f,'text');for(const n of nodes){
  const id=n.id.endsWith('0')?'one':'two';
  const rec={id:n.id,taskId:'project',runId:'text',nodeId:n.id,nodeType:n.type,definitionVersion:1,status:'succeeded' as const,startedAt:new Date().toISOString(),
   inputs:n.type==='output'?{value:id}:{},config:n.type==='text.template'?{template:id}:{},outputs:{text:id}};
  await f.app.store.upsertNodeRun(rec);
 }
 await f.select('replacement','one',1);const ids=(await f.plan()).items.map((i:any)=>i.nodeId);
 assert.ok(ids.includes('template-0'));assert.ok(ids.includes('scalar-0'));assert.ok(!ids.includes('template-1'));assert.ok(!ids.includes('scalar-1'));
});
test('current deterministic input output supersedes an earlier record while retaining old pixels in history',async t=>{
 const f=await canvasFixture(t);
 await change(f,[{type:'add_node',node:node('upload','input',{files:constant([f.ref('one',7)])})}]);
 await begin(f,'input');await f.record('input','upload','input',{files:[f.ref('one',7)]},{files:[f.ref('one',7)],text:'',data:{}});
 await change(f,[{type:'bind_input',id:'upload',inputName:'files',value:constant([f.ref('two',8)])}]);
 const view=(await f.call('GET','/canvas-images')).images.find((v:any)=>v.nodeId==='upload');
 assert.equal(view.current.assetId,'two');assert.deepEqual(view.versions.map((v:any)=>v.assetId),['one','two']);
 const {run}=await submit(f,node('consumer','output',{value:ref('upload','files','0')}),'upload',undefined,200,[picture('upload','files',0,'two',8)]);
 assert.deepEqual((await f.app.store.getSnapshot(run.id))?.reuseOutputs?.upload.files,[f.ref('two',8)]);
});
test('a pass-through array and an indirect read preserve the unchanged sibling slot',async t=>{
 const f=await canvasFixture(t);
 const pass=node('pass','output',{value:ref('src','images')});
 const first=node('first','output',{value:ref('pass','value','0')});
 const second=node('second','output',{value:ref('pass','value','1')});
 await change(f,[...[pass,first,second].map(n=>({type:'add_node' as const,node:n})),{type:'set_edges',edges:[...f.task.graph.edges,
   edge('src','pass'),edge('pass','first'),edge('pass','second')]}]);
 await begin(f,'through');await f.record('through','pass','output',{value:[f.ref('one',7),f.ref('two',8)]},{value:[f.ref('one',7),f.ref('two',8)]});
 await f.record('through','first','output',{value:f.ref('one',7)},{value:'first'});
 await f.record('through','second','output',{value:f.ref('two',8)},{value:'second'});
 await f.select('replacement','one',1);
 const pending=(await f.plan()).items.map((i:any)=>i.nodeId);
 assert.ok(pending.includes('first'));assert.ok(!pending.includes('second'));
});
test('an indirectly referenced pending result is a required update dependency through a control-only intermediate',async t=>{
 const f=await canvasFixture(t);
 await change(f,[{type:'add_node',node:node('barrier','output',{value:constant('go')})},
   {type:'add_node',node:node('indirect','output',{value:ref('grid','images','0')})},
   {type:'set_edges',edges:[...f.task.graph.edges,edge('grid','barrier'),edge('barrier','indirect')]}]);
 await begin(f,'reads');await f.record('reads','barrier','output',{value:'go'},{value:'go'});
 await f.record('reads','indirect','output',{value:f.ref('grid-old',1)},{value:'done'});
 await f.select('replacement','one',1);const p=await f.plan();
 assert.ok(p.items.find((i:any)=>i.nodeId==='indirect').dependencies.includes('grid'));
});
test('an idempotent replay returns its original HTTP response and emits no stale SSE event',async t=>{
 const f=await canvasFixture(t);
 await f.app.store.claimRun('initial');await f.app.store.finishRun('initial','succeeded');
 let ready!:()=>void;const initialized=new Promise<void>(r=>{ready=r;});
 const original=f.app.store.projectSnapshot.bind(f.app.store);
 t.mock.method(f.app.store,'projectSnapshot',async(id:string)=>{const snapshot=await original(id);ready();return snapshot;});
 const stream=f.app.inject({url:'/api/tasks/project/events'});await initialized;
 const payload={requestId:'once',expectedRevision:0,node:node('once','output'),run:true};
 const first=await f.call('POST','/canvas-operations',payload);
 await f.app.store.claimRun(first.run.id);await f.app.store.finishRun(first.run.id,'succeeded');
 assert.deepEqual(await f.call('POST','/canvas-operations',payload),first);
 assert.equal((await f.app.inject({method:'DELETE',url:'/api/tasks/project'})).statusCode,200);
 const body=(await stream).body;assert.equal(body.match(/event: run.updated/g)?.length,1);assert.equal(body.match(/event: canvas.updated/g)?.length,1);
});

