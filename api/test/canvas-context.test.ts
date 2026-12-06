import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node,slot} from './helpers/canvas.js';
import {applyOperations} from '../src/domain.js';

test('ordinary graph saves retain exact prompt, binding and deleted identity while layout stays separate',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{size:'2K'},inputsValues:{prompt:{type:'constant',content:'original'}}}}]));
 await app.store.updateTask('project',1,task=>applyOperations(task,[{type:'update_node',id:'src',data:{inputsValues:{prompt:{type:'constant',content:'changed'}}}},{type:'remove_node',id:'other'}]));
 await app.store.updateTask('project',2,task=>applyOperations(task,[{type:'update_node',id:'src',position:{x:100,y:20}}]));
 const page=await call('GET','/canvas-changes');
 assert.equal(page.events.length,2);
 assert.ok(page.events[1].data.changes.some((c:any)=>c.id==='src'&&c.path==='/data/inputsValues'&&c.before.prompt.content==='original'&&c.after.prompt.content==='changed'));
 assert.ok(page.events[1].data.changes.some((c:any)=>c.entity==='node'&&c.id==='other'&&c.before.type==='output'&&c.after===undefined));
 assert.equal(page.events[1].data.actor.kind,'human');
 const w=await app.store.workspace('project');
 assert.equal(w.semanticRevision,2);assert.equal(w.layoutRevision,2);
 assert.equal(w.events.filter(e=>e.type==='canvas.layout_changed').length,2);
});

test('commands record semantic deltas once in the owning workspace and replay never duplicates them',async t=>{
 const {app,call}=await canvasFixture(t);
 const input={commandId:'one-command',expectedRevision:0,operations:[{type:'update_node',id:'src',data:{config:{size:'2K'}}}]};
 const first=await call('POST','/commands',input);assert.deepEqual(await call('POST','/commands',input),first);
 const w=await app.store.workspace('project');
 assert.equal(w.semanticRevision,1);
 assert.equal(w.events.filter(e=>e.type==='canvas.changed').length,1);
 assert.equal(w.events.find(e=>e.type==='canvas.changed')?.commandId,'one-command');
 assert.ok(w.events.some(e=>e.type==='task.updated'));
});

test('source relationships expose exact fixed assets without changing scheduling edges',async t=>{
 const {app,call,task}=await canvasFixture(t);
 const snapshot=await call('GET','');
 const source=snapshot.canvasRelationships.find((r:any)=>r.kind==='source'&&r.targetNodeID==='grid');
 assert.equal(source.sourceNodeID,'src');assert.equal(source.readOnly,true);assert.match(source.id,/^source:/);
 assert.deepEqual(source.assetRefs.map((r:any)=>[r.assetId,r.version]),[['one',7],['two',8]]);
 assert.deepEqual((await app.store.getTask('project'))?.graph.edges,task.graph.edges);
 const context=await call('GET','/canvas-context?nodeIds='+encodeURIComponent(JSON.stringify(['grid'])));
 assert.equal(context.protocol,'canvas-context/1');assert.equal(context.projectId,'project');
 assert.deepEqual(context.coverage.includedNodeIds[0],'grid');
 assert.ok(context.nodes.some((n:any)=>n.id==='src'));
 assert.equal(context.nodes.find((n:any)=>n.id==='grid').configuration.inputsValues.images.type,'constant');
});

test('selection A to B to A preserves changes and intervening unknown work in current control',async t=>{
 const {app,call,select}=await canvasFixture(t);
 await select('replacement');
 await app.store.createRun({id:'uncertain',taskId:'project',operation:'execute',nodeId:'src',scope:'node',status:'unknown',inputRevision:1,createdAt:'2026-01-02T00:00:00Z',updatedAt:'2026-01-02T00:00:00Z'});
 await select('one','replacement',1,'restore');
 const context=await call('GET','/canvas-context');
 assert.ok(context.control.runs.some((r:any)=>r.id==='uncertain'&&r.status==='unknown'));
 const events=(await call('GET','/canvas-changes')).events;
 assert.equal(events.filter((e:any)=>e.data.changes.some((c:any)=>c.entity==='imageSelection'&&c.id===slot)).length,2);
});

test('fixed-watermark paging retains older changes and discloses scoped totals and bounded configuration',async t=>{
 const {app,call}=await canvasFixture(t);
 for(let i=0;i<24;i++)await app.store.updateTask('project',i,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{size:'2K',prompt:'x'.repeat(6000)+i}}}]));
 const first=await call('GET','/canvas-changes?limit=3');
 assert.equal(first.events.length,3);assert.equal(first.hasMore,true);assert.equal(first.total,24);
 await app.store.updateTask('project',24,task=>applyOperations(task,[{type:'add_node',node:node('later','output')}]));
 let page=first;const all=[...page.events];while(page.hasMore){page=await call('GET',`/canvas-changes?limit=3&afterSequence=${page.nextSequence}&throughSequence=${first.watermark}`);all.push(...page.events);}
 assert.equal(all.length,24);assert.equal(page.watermark,first.watermark);
 const context=await call('GET','/canvas-context?nodeLimit=2');
 assert.equal(context.coverage.partial,true);assert.equal(context.coverage.totalNodes,5);
 const prompt=context.nodes.find((n:any)=>n.id==='src').configuration.config.prompt;
 assert.equal(prompt.characters,6002);assert.equal(prompt.readWith.tool,'get_node');assert.ok(prompt.preview.length<6002);
 assert.equal((await app.store.getTask('project'))?.graph.nodes[0].data.config?.prompt,'x'.repeat(6000)+'23');
});

test('both context route prefixes validate queries and project identity',async t=>{
 const {app}=await canvasFixture(t);
 for(const prefix of ['/api','/internal']){
  const headers=prefix==='/internal'?{'x-internal-token':'canvas-test-token'}:{};
  for(const query of ['nodeIds=bad','nodeIds=%5B1%5D','nodeLimit=0','afterSequence=-1','nodeLimit=51']){
   const r=await app.inject({url:`${prefix}/tasks/project/canvas-context?${query}`,headers});assert.equal(r.statusCode,400,r.body);
  }
  for(const query of ['limit=101','afterSequence=NaN','throughSequence=-1','afterSequence=3&throughSequence=2']){
   const r=await app.inject({url:`${prefix}/tasks/project/canvas-changes?${query}`,headers});assert.equal(r.statusCode,400,r.body);
  }
  assert.equal((await app.inject({url:`${prefix}/tasks/missing/canvas-context`,headers})).statusCode,404);
  assert.equal((await app.inject({url:`${prefix}/tasks/project/canvas-context`,headers})).statusCode,200);
 }
});

test('context bounds historical long values while the dedicated entity change reader keeps exact originals',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{prompt:'long'.repeat(2000)}}}]));
 const context=await call('GET','/canvas-context');
 const change=context.changes.events[0].data.changes.find((c:any)=>c.path==='/data/config');
 assert.equal(change.after.prompt.characters,8000);assert.equal(change.after.prompt.readWith.tool,'read_canvas_changes');
 const full=await call('GET','/canvas-changes?nodeId=src');
 assert.equal(full.events.length,1);assert.equal(full.events[0].data.changes[0].after.prompt,'long'.repeat(2000));
});

test('upload and automatic adoption preserve actor and exact selections without conflating review',async t=>{
 const {app,call,select,plan,asset,record,ref}=await canvasFixture(t);
 const boundary='canvas-upload';
 const upload=await app.inject({method:'POST',url:'/api/tasks/project/uploads',headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="new.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-new material\r\n--${boundary}--\r\n`)});
 assert.equal(upload.statusCode,200,upload.body);
 assert.ok((await call('GET','/canvas-changes')).events.some((e:any)=>e.data.reason==='upload'&&e.data.actor.kind==='human'));
 let revision=(await app.store.getTask('project'))!.revision;
 await select('replacement','one',revision,'choose-after-upload');
 const p=await plan();revision=(await app.store.getTask('project'))!.revision;
 const {run}=await call('POST','/canvas-updates',{requestId:'update-after-upload',expectedRevision:revision,contentId:slot,scopeHash:p.scopeHash,nodeIds:['grid']});
 await app.store.claimRun(run.id);await asset('grid-new','layout','grid',2);
 await record(run.id,'grid','image.grid',{images:[ref('replacement'),ref('two',8)]},{images:[ref('grid-new',2)]},'succeeded',{[slot]:ref('replacement')});
 const events=(await call('GET','/canvas-changes')).events;
 const adoption=events.find((e:any)=>e.data.reason==='canvas.adopt');
 assert.equal(adoption.data.actor.kind,'system');assert.equal(adoption.data.actor.runId,run.id);
 const context=await call('GET','/canvas-context');
 const grid=context.nodes.find((n:any)=>n.id==='grid');
 assert.equal(grid.currentSelection[0].current.assetId,'grid-new');assert.equal(grid.currentSelection[0].current.assetVersion,2);
 assert.equal(grid.review.status,'not_checked');
});

test('default projection bounds large goals, proposals, histories and source lists while explicit reads recover complete data',async t=>{
 const {app,call}=await canvasFixture(t);const long='very-long-evidence '.repeat(9000);
 const admitted=await app.store.admitChat('project',{message:long,requestId:'large-goal'});
 await app.store.workspaceEdit('project',async w=>{
  w.goal!.plan=[{id:'big-plan',title:long,nodeIds:['src']}];
  w.agentTasks.push({id:'expert',taskId:'project',goalId:w.goal!.id,parentRunId:admitted.run.id,runId:'expert-run',requestId:'expert-request',role:'analysis',title:'analysis',instructions:long,context:long,dependsOn:[],inputRefs:[],status:'succeeded',proposal:{content:long},summary:long,createdAt:'2026-01-01',updatedAt:'2026-01-01',fingerprint:'private'});
 });
 await app.store.updateTask('project',1,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{prompt:long}}}]));
 const compact=await call('GET','/canvas-context');
 assert.ok(JSON.stringify(compact).length<30000);
 assert.equal(compact.control.goal.requirement.characters,long.length);
 assert.equal(compact.control.agentTasks[0].proposal.content.readWith.tool,'read_canvas_context');
 assert.equal(compact.control.runs.find((r:any)=>r.id===admitted.run.id).message,undefined);
 assert.equal(compact.control.runs.find((r:any)=>r.id===admitted.run.id).modelSnapshot,undefined);
 const complete=await call('GET','/canvas-context?includeDetails=true');
 assert.equal(complete.control.goal.requirement,long);assert.equal(complete.control.agentTasks[0].proposal.content,long);
 assert.equal(complete.changes.events[0].data.changes[0].after.prompt,long);
 const original=await call('GET','/canvas-changes');assert.equal(original.events[0].data.changes[0].after.prompt,long);
 assert.equal((await app.inject('/api/tasks/project/canvas-context?includeDetails=maybe')).statusCode,400);
});

test('latest semantic changes beyond the first page prioritize late nodes and retain a complete interval summary',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,Array.from({length:100},(_,i)=>({type:'add_node',node:node('extra-'+i,'output')}))));
 for(let i=0;i<33;i++)await app.store.updateTask('project',i+1,task=>applyOperations(task,[{type:'update_node',id:'extra-99',data:{inputsValues:{value:{type:'constant',content:'late prompt '+i}}}}]));
 const context=await call('GET','/canvas-context?nodeLimit=2');
 assert.equal(context.nodes[0].id,'extra-99');assert.equal(context.nodes[0].configuration.inputsValues.value.content,'late prompt 32');
 const summary=context.changes.summary;
 assert.equal(summary.totalEvents,34);assert.equal(summary.throughSequence,context.view.eventSequence);
 const latest=summary.items.find((item:any)=>item.entity==='node'&&item.id==='extra-99'&&item.path==='/data/inputsValues');
 assert.equal(latest.count,33);assert.deepEqual(latest.before,{});assert.equal(latest.after.value.content,'late prompt 32');
 assert.equal(latest.readWith.tool,'read_canvas_changes');assert.equal(summary.coverage.partial,true);
 assert.equal(context.changes.hasMore,true);assert.equal(context.changes.events.length,20);
});

test('internal semantic writes identify the assistant without inventing a run from a request trace',async t=>{
 const {app,call}=await canvasFixture(t);
 const response=await app.inject({method:'POST',url:'/internal/tasks/project/commands',headers:{'x-internal-token':'canvas-test-token'},payload:{commandId:'internal',expectedRevision:0,operations:[{type:'update_node',id:'src',data:{config:{size:'2K'}}}]}});
 assert.equal(response.statusCode,200,response.body);
 await app.store.updateTask('project',1,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{size:'4K'}}}]),'trace-only');
 const events=(await call('GET','/canvas-changes')).events;
 assert.equal(events[0].data.actor.kind,'assistant');assert.equal(events[0].data.actor.runId,undefined);
 assert.equal(events[1].data.actor.kind,'assistant');assert.equal(events[1].data.actor.runId,undefined);
});

test('a failed attempt with current configuration never makes the still-selected old image fresh',async t=>{
 const {app,call,record}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{size:'4K'}}}]));
 await app.store.createRun({id:'failed-new-config',taskId:'project',operation:'execute',nodeId:'src',scope:'node',status:'queued',inputRevision:1,createdAt:'2026-01-02T00:00:00Z',updatedAt:'2026-01-02T00:00:00Z'});
 await record('failed-new-config','src','image.generate',{}, {},'failed');
 const source=(await call('GET','/canvas-context')).nodes.find((n:any)=>n.id==='src');
 assert.equal(source.execution.status,'failed');assert.equal(source.currentSelection[0].current.assetId,'one');
 assert.equal(source.freshness.status,'stale');
 assert.equal(source.freshness.selections[0].assetId,'one');assert.equal(source.freshness.selections[0].producerRunId,'initial');
});
