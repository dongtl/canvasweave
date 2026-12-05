import test from 'node:test';
import assert from 'node:assert/strict';
import {deriveDeliveryReport,type DeliveryData} from '../src/delivery.js';
import type {Task,Goal,Run,NodeRun} from '../src/contracts.js';
const stamp='2026-12-05T00:00:00.000Z';
function fixture():DeliveryData {
  const original={schemaVersion:2 as const,nodes:[{id:'parse',type:'tool.json.parse',position:{x:0,y:0},data:{label:'Required processing'}},{id:'image',type:'image.generate',position:{x:500,y:0},data:{label:'Final image'}}],edges:[{sourceNodeID:'parse',targetNodeID:'image'}]};
  const task:Task={id:'task',title:'Evidence',requirement:'Run the existing processing step, correct its failure, then create the final image',revision:3,messages:[],createdAt:stamp,updatedAt:stamp,graph:{...original,nodes:original.nodes.slice(1),edges:[]}};
  const goal:Goal={id:'goal',taskId:'task',parentRunId:'chat',requirement:task.requirement,status:'active',plan:[],constraints:[],resumeCount:0,createdAt:stamp,updatedAt:stamp};
  const runs:Run[]=[{id:'chat',taskId:'task',goalId:'goal',operation:'chat',status:'running',inputRevision:0,createdAt:stamp,updatedAt:stamp}];
  return {task,goal,goals:[goal],runs,records:[],assets:[],semanticRevision:0,sessions:[],imageRequired:false,captured:new Map([['chat',original]])};
}
test('review evidence includes original scope, current graph and the complete execution ledger',()=>{
  const data=fixture(),report=deriveDeliveryReport(data);
  const evidence=report.executionEvidence! as any;
  assert(evidence.originalGraph.nodes.some((n:any)=>n.id==='parse'));
  assert(!evidence.currentGraph.nodes.some((n:any)=>n.id==='parse'));
  assert.deepEqual(evidence.nodeRuns,[]);
  assert.equal(evidence.originalScopeCaptured,true);
});
test('a changed processing outcome invalidates old review scope even if images and graph are unchanged',()=>{
  const data=fixture(),before=deriveDeliveryReport(data);
  data.runs[0].status='succeeded';assert.equal(deriveDeliveryReport(data).scopeHash,before.scopeHash,'Coordinator bookkeeping must not invalidate its own review');
  const run:Run={id:'execution',taskId:'task',goalId:'goal',parentRunId:'chat',operation:'execute',status:'succeeded',inputRevision:3,createdAt:stamp,updatedAt:stamp};
  data.runs.push(run);
  data.records.push({id:'record',runId:run.id,taskId:'task',nodeId:'parse',nodeType:'tool.json.parse',definitionVersion:1,status:'succeeded',inputs:{text:'{"theme":"blue"}'},outputs:{data:{theme:'blue'}},startedAt:stamp} as NodeRun);
  assert.notEqual(deriveDeliveryReport(data).scopeHash,before.scopeHash);
});
test('large text is explicitly unavailable in the evidence index, never a hidden content verification',()=>{
  const data=fixture(),large='material text '.repeat(1000);
  data.goal.plan=[{id:'chosen',nodeIds:['image'],required:true}];
  data.records.push({id:'record',runId:'manual',taskId:'task',nodeId:'image',nodeType:'image.generate',definitionVersion:1,status:'failed',inputs:{prompt:large},startedAt:stamp} as NodeRun);
  const evidence=deriveDeliveryReport(data).executionEvidence as any;
  assert.equal(evidence.nodeRuns[0].inputs.prompt.contentAvailable,false);
  assert.equal(evidence.nodeRuns[0].inputs.prompt.characters,large.length);
  assert(!JSON.stringify(evidence).includes(large));
});
test('an unrelated node contributes its identity, not its private content or historical runs',()=>{
  const data=fixture();data.task.graph.nodes.push({id:'unrelated',type:'text.template',position:{x:0,y:0},data:{config:{template:'Unrelated private source text'}}});
  data.records.push({id:'other',runId:'old',taskId:'task',nodeId:'unrelated',nodeType:'text.template',definitionVersion:1,status:'succeeded',inputs:{},outputs:{text:'Unrelated private output'},startedAt:stamp});
  const evidence=deriveDeliveryReport(data).executionEvidence as any;
  assert(evidence.currentGraph.nodes.some((n:any)=>n.id==='unrelated'));
  assert(!JSON.stringify(evidence).includes('Unrelated private'));
  assert(!evidence.nodeRuns.some((r:any)=>r.id==='other'));
});
