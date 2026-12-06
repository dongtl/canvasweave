import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node,slot} from './helpers/canvas.js';
import {applyOperations} from '../src/domain.js';

const scoped=(id:string,extra='')=>'/canvas-context?nodeIds='+encodeURIComponent(JSON.stringify([id]))+extra;
const member=(id:string,goalId:string,inputRefs:string[]=[])=>({id,taskId:'project',goalId,parentRunId:'parent',runId:id+'-run',requestId:id,role:'analysis',title:id,instructions:id+' private instructions',inputRefs,dependsOn:[],status:'succeeded',createdAt:'2026-01-01',updatedAt:'2026-01-01',fingerprint:'private'});

test('explicit scopes filter individual changes, summaries, experts and workspace facts',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'add_node',node:node('a','output')},{type:'add_node',node:node('b','output')}]));
 const chat=await app.store.admitChat('project',{message:'work on a',requestId:'goal'});
 await app.store.workspaceEdit('project',async w=>{w.agentTasks.push(member('expert-a',chat.run.goalId!,['a']),member('expert-b',chat.run.goalId!,['b']),member('old-goal','old',['a']));});
 await app.store.saveEntry('project',{kind:'note',title:'fact-a',content:'A facts',refs:[{nodeId:'a'}]});
 await app.store.saveEntry('project',{kind:'note',title:'fact-b',content:'B secret',refs:[{nodeId:'b'}]});
 await app.store.updateTask('project',2,task=>applyOperations(task,[{type:'update_node',id:'a',data:{config:{prompt:'A prompt'}}},{type:'update_node',id:'b',data:{config:{prompt:'B secret prompt'}}}]));
 const context=await call('GET',scoped('a'));
 assert.ok(!JSON.stringify(context.changes).includes('B secret prompt'));
 assert.ok(context.changes.events.every((e:any)=>e.data.changes.every((c:any)=>c.entity!=='node'||c.id==='a')));
 assert.deepEqual(context.control.agentTasks.map((m:any)=>m.id),['expert-a']);
 assert.deepEqual(context.workspace.entries.items.map((e:any)=>e.title),['fact-a']);
 assert.ok(context.changes.scope.nodeIds.includes('a'));
});

test('same-goal user supplements and new facts enter the next scoped state with exact existing read tools',async t=>{
 const {app,call}=await canvasFixture(t);
 const first=await app.store.admitChat('project',{message:'make output',requestId:'first'});
 const initial=await call('GET',scoped('src'));
 await app.store.admitChat('project',{message:'只改排版 '+('important '.repeat(500)),requestId:'supplement'});
 await app.store.saveEntry('project',{kind:'note',title:'new fact',content:'source '.repeat(500),refs:[{nodeId:'src'}]});
 const next=await call('GET',scoped('src'));
 assert.equal(next.goalId,first.run.goalId);assert.ok(next.userMessages.watermark>initial.userMessages.watermark);
 assert.ok(next.userMessages.items.at(-1).text.preview.startsWith('只改排版'));
 assert.deepEqual(Object.keys(next.userMessages.items.at(-1).text.readWith).sort(),['limit','offset','tool']);
 assert.equal(next.userMessages.items.at(-1).text.readWith.tool,'read_task_conversation');
 assert.equal(next.workspace.entries.items[0].title,'new fact');
 assert.equal(next.workspace.entries.items[0].content.readWith.tool,'read_workspace_entries');
 assert.equal((await call('GET',scoped('src','&includeDetails=true'))).workspace.entries.items[0].content,'source '.repeat(500));
});

test('prepared review batches and reviews of other outputs do not become recorded reviews',async t=>{
 const {app,call}=await canvasFixture(t);const asset=(await app.store.listAssets('project')).find(a=>a.id==='one')!;
 const identity={assetId:'one',version:7,sourceHash:(asset.metadata.storage as any).sha256};
 const batch={id:'one-batch',images:[identity],assignments:[{itemId:'item',checkId:'quality',description:'quality',outputAssetIds:['one']}]};
 await app.store.workspaceEdit('project',async w=>{w.deliverySessions=[{id:'prepared',goalId:'goal',scopeHash:'scope',requirementsHash:'requirements',attempt:1,status:'reviewing',ownerRunId:'owner',requestKey:'key',batches:[batch],observations:[],reviews:[]}];});
 assert.equal((await call('GET',scoped('src'))).nodes[0].review.status,'not_checked');
 await app.store.workspaceEdit('project',async w=>{w.deliverySessions![0].batches.push({id:'other-batch',images:[{...identity,assetId:'two',version:8}],assignments:[{itemId:'other',checkId:'quality',description:'quality',outputAssetIds:['two']}]});w.deliverySessions![0].reviews=[{batchId:'other-batch',results:[{itemId:'other',checkId:'quality',verdict:'passed',findings:[]}]}];});
 const review=(await call('GET',scoped('src'))).nodes[0].review;
 assert.ok(!review.history?.some((r:any)=>r.assetId==='one'));
});

test('reviews of selected uploads use the shared createdAt identity and real result assignments',async t=>{
 const {app,call,select}=await canvasFixture(t);await select('replacement');
 const asset=(await app.store.listAssets('project')).find(a=>a.id==='replacement')!;
 const identity={assetId:asset.id,version:asset.createdAt,sourceHash:(asset.metadata.storage as any).sha256};
 await app.store.workspaceEdit('project',async w=>{w.deliverySessions=[{id:'reviewed',goalId:'old-goal',scopeHash:'scope',requirementsHash:'old-requirements',attempt:1,status:'ready',ownerRunId:'owner',requestKey:'key',batches:[{id:'batch',images:[identity],assignments:[{itemId:'item',checkId:'quality',description:'quality',outputAssetIds:[asset.id]}]}],observations:[],reviews:[{batchId:'batch',results:[{itemId:'item',checkId:'quality',verdict:'passed',findings:['actual review']}]}]}];});
 const review=(await call('GET',scoped('src'))).nodes[0].review;
 assert.equal(review.status,'recorded');assert.equal(review.applicability,'verify_current_requirements');
 assert.equal(review.history[0].asset.version,asset.createdAt);
});

test('default lists are bounded with counts and explicit expansion while critical uncertainty stays visible',async t=>{
 const {app,call,record,ref}=await canvasFixture(t);
 const chat=await app.store.admitChat('project',{message:'scope',requestId:'goal'});
 await app.store.updateTask('project',1,task=>applyOperations(task,Array.from({length:80},(_,i)=>({type:'add_node',node:node('n'+i,'output',{value:{type:'constant',content:ref('one',7)}})}))));
 await app.store.createRun({id:'many-slots',taskId:'project',operation:'execute',status:'queued',nodeId:'src',scope:'node',inputRevision:2,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
 await app.store.claimRun('many-slots');await record('many-slots','src','image.generate',{}, {images:Array.from({length:80},()=>ref('one',7))});await app.store.finishRun('many-slots','succeeded');
 await app.store.workspaceEdit('project',async w=>{for(let i=0;i<1000;i++)w.agentTasks.push(member('m'+i,chat.run.goalId!,['src']));});
 const context=await call('GET',scoped('src','&nodeLimit=50'));
 assert.ok(context.control.agentTasks.length<=20);assert.equal(context.control.agentTaskCoverage.total,1000);assert.equal(context.control.agentTaskCoverage.hasMore,true);
 assert.ok(context.relationships.length<=40);assert.equal(context.relationshipCoverage.hasMore,true);
 const src=context.nodes.find((n:any)=>n.id==='src');assert.ok(src.currentSelection.length<=16);assert.equal(src.selectionCoverage.total,80);
 assert.ok(src.freshness.selections.length<=16);assert.ok(context.coverage.remainingNodeIds.length<=25);assert.ok(context.readMore.nodes.nodeIds.length<=25);
 assert.ok(context.coverage.scopeNodeIds.length<=50);assert.ok(context.changes.scope.nodeIds.length<=50);
 assert.equal((await call('GET',scoped('src','&includeDetails=true'))).control.agentTasks.length,1000);
});

test('first explicit image selection records the actual latest image rather than the earliest baseline',async t=>{
 const {app,call,asset,record,ref,select}=await canvasFixture(t);
 await asset('newer','generated','src',18);await asset('choice','generated','src',23);
 await app.store.createRun({id:'new-generation',taskId:'project',operation:'execute',status:'queued',nodeId:'src',scope:'node',inputRevision:0,createdAt:'2026-01-02',updatedAt:'2026-01-02'});
 await app.store.claimRun('new-generation');await record('new-generation','src','image.generate',{}, {images:[ref('newer',18)]});await app.store.finishRun('new-generation','succeeded');
 assert.equal((await call('GET','/canvas-images')).images.find((v:any)=>v.id===slot).current.assetId,'newer');
 await select('choice','newer');
 const event=(await call('GET','/canvas-changes')).events.find((e:any)=>e.type==='canvas.changed');
 const change=event.data.changes.find((c:any)=>c.entity==='imageSelection'&&c.id===slot);
 assert.equal(change.before.assetId,'newer');assert.equal(change.before.version,18);assert.equal(change.after.assetId,'choice');assert.equal(change.after.version,23);
});

test('canvas changes distinguish a saved operation from a command that admitted an actual run',async t=>{
 const {call}=await canvasFixture(t);
 const saved=await call('POST','/canvas-operations',{requestId:'saved',expectedRevision:0,node:node('saved','output'),run:false});
 const running=await call('POST','/canvas-operations',{requestId:'running',expectedRevision:saved.task.revision,node:node('running','output'),run:true});
 const events=(await call('GET','/canvas-changes')).events;
 assert.equal(events.find((e:any)=>e.commandId==='saved').data.runSubmitted,false);
 assert.equal(events.find((e:any)=>e.commandId==='running').data.runSubmitted,true);
 assert.equal(events.find((e:any)=>e.commandId==='running').runId,running.run.id);
});

test('literal ref-shaped JSON is data while real input and configuration templates expose source relationships',async t=>{
 const {app,call}=await canvasFixture(t);
 const templated=node('templated','output',{value:{type:'template',content:'{{src.images}}'}});templated.data.config={caption:'{{grid.images}}'};
 await app.store.updateTask('project',0,task=>applyOperations(task,[
  {type:'add_node',node:node('literal','output',{value:{type:'constant',content:{type:'ref',content:['src','images']}}})},
  {type:'add_node',node:templated},
  {type:'set_edges',edges:[...task.graph.edges,{sourceNodeID:'src',targetNodeID:'templated'},{sourceNodeID:'grid',targetNodeID:'templated'}]},
 ]));
 const relationships=(await call('GET','')).canvasRelationships.filter((r:any)=>r.kind==='source');
 assert.ok(!relationships.some((r:any)=>r.targetNodeID==='literal'));
 assert.ok(relationships.some((r:any)=>r.sourceNodeID==='src'&&r.targetNodeID==='templated'));
 assert.ok(relationships.some((r:any)=>r.sourceNodeID==='grid'&&r.targetNodeID==='templated'));
});

test('stopped completed goals remain accessible through fixed-watermark control history after a new goal starts',async t=>{
 const {app,call}=await canvasFixture(t);
 const first=await app.store.admitChat('project',{message:'G1',requestId:'g1'});
 await app.store.claimRun(first.run.id);await app.store.finishRun(first.run.id,'succeeded','done');
 await app.store.stopGoal('project',first.run.goalId);
 const second=await app.store.admitChat('project',{message:'G2',requestId:'g2'});
 assert.notEqual(second.run.goalId,first.run.goalId);
 const firstPage=await call('GET','/canvas-changes?limit=1');
 let page=firstPage;const events=[...page.events];while(page.hasMore){page=await call('GET',`/canvas-changes?afterSequence=${page.nextSequence}&throughSequence=${firstPage.watermark}&limit=1`);events.push(...page.events);}
 assert.ok(events.some((e:any)=>e.type==='goal.stopped'&&e.goalId===first.run.goalId));
 const context=await call('GET',scoped('src'));assert.ok(context.control.history.items.some((e:any)=>e.type==='goal.stopped'&&e.goalId===first.run.goalId));
});

test('node reread call arguments match the actual get_node tool signature',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'update_node',id:'src',data:{config:{prompt:'long'.repeat(1000)}}}]));
 const prompt=(await call('GET',scoped('src'))).nodes[0].configuration.config.prompt;
 assert.deepEqual(prompt.readWith,{tool:'get_node',node_id:'src'});
});

test('a scoped node retains the exact historical disconnected edge even after its old neighbor leaves current scope',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'add_node',node:node('a','output')},{type:'add_node',node:node('b','output')},{type:'set_edges',edges:[...task.graph.edges,{sourceNodeID:'a',targetNodeID:'b'}]}]));
 const before=(await app.store.workspace('project')).events.at(-1)!.sequence;
 await app.store.updateTask('project',1,task=>applyOperations(task,[{type:'set_edges',edges:task.graph.edges.filter(edge=>edge.sourceNodeID!=='a')} ]));
 const context=await call('GET',scoped('b',`&afterSequence=${before}`));
 const edge=context.changes.events.flatMap((e:any)=>e.data.changes??[]).find((c:any)=>c.entity==='relationships');
 assert.deepEqual(edge.before,[{sourceNodeID:'a',targetNodeID:'b'}]);assert.deepEqual(edge.after,[]);
 assert.equal(context.changes.summary.items[0].entity,'relationships');
 assert.ok(!context.nodes.some((n:any)=>n.id==='a'));
});

test('raw node-filtered history keeps one fixed event set across topology changes between pages',async t=>{
 const {app,call}=await canvasFixture(t);
 await app.store.updateTask('project',0,task=>applyOperations(task,[{type:'add_node',node:node('a','output')},{type:'add_node',node:node('b','output')},{type:'set_edges',edges:[...task.graph.edges,{sourceNodeID:'a',targetNodeID:'b'}]}]));
 for(let i=0;i<4;i++)await app.store.updateTask('project',i+1,task=>applyOperations(task,[{type:'update_node',id:i%2?'a':'b',data:{config:{value:i}}}]));
 const expected=await call('GET','/canvas-changes?nodeId=b&limit=100');
 assert.ok(expected.events.every((e:any)=>(e.data.changes??[]).every((c:any)=>c.entity!=='node'||c.id==='b')));
 let page=await call('GET',`/canvas-changes?nodeId=b&limit=1&throughSequence=${expected.watermark}`);const events=[...page.events];
 await app.store.updateTask('project',5,task=>applyOperations(task,[{type:'set_edges',edges:task.graph.edges.filter(edge=>edge.sourceNodeID!=='a')} ]));
 while(page.hasMore){page=await call('GET',`/canvas-changes?nodeId=b&limit=1&throughSequence=${expected.watermark}&afterSequence=${page.nextSequence}`);events.push(...page.events);assert.equal(page.total,expected.total);}
 assert.deepEqual(events.map((e:any)=>e.id),expected.events.map((e:any)=>e.id));
});
