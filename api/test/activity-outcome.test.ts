import test from 'node:test';
import assert from 'node:assert/strict';
import {projectActivity,type ActivityData} from '../src/activity.js';
import type {ExecutionFailure,Goal,NodeRun,Run,Task} from '../src/contracts.js';

const time=(seconds:number)=>new Date(Date.UTC(2026,11,6,0,0,seconds)).toISOString();
const rejected:ExecutionFailure={schemaVersion:1,code:'PROVIDER_REQUEST_REJECTED',category:'provider',phase:'execution',
  submission:'sent',recovery:'diagnose',message:'Provider rejected the request',nodeId:'image-4'};

function frozenImages():ActivityData {
  const nodes=Array.from({length:6},(_,i)=>({id:`image-${i+1}`,type:'image.generate',position:{x:0,y:0},
    data:{label:`Image ${i+1}`,inputsValues:{prompt:{type:'constant' as const,content:'Corrected prompt'}}}}));
  const graph:Task['graph']={schemaVersion:2,nodes,edges:[]};
  const task:Task={id:'task',title:'Project',requirement:'Project',graph,revision:2,messages:[],createdAt:time(0),updatedAt:time(40)};
  const goal:Goal={id:'goal',taskId:task.id,parentRunId:'chat',requirement:'Create six different images',status:'completed',
    plan:[],constraints:[],resumeCount:0,createdAt:time(0),updatedAt:time(40)};
  const chat:Run={id:'chat',taskId:task.id,goalId:goal.id,operation:'chat',status:'succeeded',inputRevision:0,
    createdAt:time(0),updatedAt:time(39)};
  const first:Run={...chat,id:'first',operation:'execute',scope:'node',nodeId:'image-4',status:'failed',failure:rejected,createdAt:time(1),updatedAt:time(10)};
  const later:Run={...first,id:'later',scope:'all',nodeId:undefined,status:'succeeded',failure:undefined,inputRevision:2,createdAt:time(12),updatedAt:time(30)};
  const failed:NodeRun={id:'failed-attempt',runId:first.id,taskId:task.id,nodeId:'image-4',nodeType:'image.generate',definitionVersion:1,
    status:'failed',failure:rejected,inputs:{prompt:'Rejected prompt'},startedAt:time(2),finishedAt:time(9)};
  const records:NodeRun[]=nodes.map((node,index)=>({id:`new-${node.id}`,runId:later.id,taskId:task.id,nodeId:node.id,nodeType:node.type,definitionVersion:1,
    status:'succeeded',inputs:{prompt:'Corrected prompt'},outputs:{images:[{assetId:`out-${node.id}`,version:1}]},startedAt:time(13+index),finishedAt:time(14+index)}));
  const assets=records.map(record=>({id:`out-${record.nodeId}`,taskId:task.id,nodeId:record.nodeId,kind:'generated' as const,
    filename:`${record.nodeId}.png`,mimeType:'image/png',url:'',version:1,createdAt:record.finishedAt!,metadata:{} as Record<string,unknown>}));
  const items=nodes.map(node=>({id:node.id,description:node.data.label,role:'final' as const,mediaType:'image',expectedCount:1,
    production:'independent' as const,checks:[{id:'references',kind:'structural' as const,rule:'reference_coverage' as const,description:'Check use of sources'}]}));
  goal.acceptance={schemaVersion:1,revision:1,sourceMessageIds:[],items,bindings:nodes.map(node=>({itemId:node.id,nodeId:node.id,output:'images'}))};
  const before=structuredClone(graph);
  before.nodes[3].data.inputsValues!.prompt={type:'constant',content:'Rejected prompt'};
  return {task,goals:[goal],runs:[chat,first,later],records:[failed,...records],assets,events:[],workspaceEvents:[],reports:{},
    currentGoalId:goal.id,captured:new Map([[first.id,before],[later.id,structuredClone(graph)]]),
    closures:{[goal.id]:{closedAt:time(40),goal,graph:structuredClone(graph),delivery:{goalId:goal.id,acceptanceRevision:1,
      scopeHash:'historical',requirementsHash:'requirements',requirements:[],issues:[],batches:[],status:'ready',
      items:items.map(item=>({id:item.id,description:item.description,findings:[],status:'ready',
        outputs:[{nodeId:item.id,output:'images',assetId:`out-${item.id}`,version:1}],
        checks:item.checks.map(check=>({...check,verdict:'passed',findings:[]}))}))}}}};
}

test('frozen delivery reports six generated results with incomplete checks and a recovered rejection',()=>{
  const data=frozenImages();
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'needs_plan');
  assert.equal(detail.delivery?.status,'needs_plan');
  assert.equal(detail.outputCount,6);
  assert.equal(detail.pendingIssueCount,0);
  assert.equal(detail.resolvedIssueCount,1);
  assert.equal(detail.unresolvedSubmission,false);
  assert.equal(detail.canContinue,true);
  assert.equal(detail.delivery?.issues.filter(issue=>issue.code==='REFERENCE_COVERAGE_SOURCES_REQUIRED').length,6);
  assert(detail.delivery?.items.every(item=>item.checks[0].verdict==='failed'));
  const issue=detail.issues.find(issue=>issue.id==='failed-attempt');
  assert.equal(issue?.state,'resolved');
  assert.equal(issue?.needsUserAction,false);
  assert.equal(issue?.message,rejected.message);
  assert.equal(issue?.runId,'first');
  assert.equal(issue?.nodeId,'image-4');
  assert.equal(detail.runs.find(run=>run.id==='first')?.status,'failed');
});

const unrelatedSuccess:Record<string,(data:ActivityData)=>void>={
  'success on a different node'(data){data.records=data.records.filter(record=>record.id!=='new-image-4');},
  'success for a different goal'(data){data.runs[2].goalId='other';},
  'stale inputs at closure'(data){data.closures!.goal.graph.nodes[3].data.inputsValues!.prompt={type:'constant',content:'Changed again'};},
  'success admitted after closure'(data){data.runs[2].createdAt=time(50);data.runs[2].updatedAt=time(60);
    for(const record of data.records.slice(1)){record.startedAt=time(51);record.finishedAt=time(52);}},
  'outcome written after closure'(data){data.records[4].finishedAt=time(50);},
  'execution started before the rejection was settled'(data){data.runs[2].createdAt=time(6);data.records[4].startedAt=time(7);},
  'cached result from a previous attempt'(data){data.assets[3].createdAt=time(0);},
  'successful status without records'(data){data.records=data.records.slice(0,1);},
  'result replaced in the frozen delivery'(data){data.closures!.goal.delivery!.items[3].outputs[0].assetId='manually-selected-older-image';},
};

for(const [description,mutate] of Object.entries(unrelatedSuccess))test(`${description} cannot cover a failed node`,()=>{
  const data=frozenImages();mutate(data);
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'failed');
  assert.equal(detail.resolvedIssueCount,0);
  assert.equal(detail.pendingIssueCount,0);
  assert.equal(detail.issues.find(issue=>issue.id==='failed-attempt')?.state,'open');
});

test('live edits after closure preserve independently frozen recovery evidence',()=>{
  const data=frozenImages();
  data.task.graph.nodes[3].data.inputsValues!.prompt={type:'constant',content:'Changed after closure'};
  data.records[4].stale=true;
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.currentInputsChanged,true);
  assert.equal(detail.status,'needs_plan');
  assert.equal(detail.issues.find(issue=>issue.id==='failed-attempt')?.state,'resolved');
});

function cachedRetry():ActivityData {
  const data=frozenImages();
  const origin=data.records[4];
  origin.inputHash='a'.repeat(64);
  data.assets[3].metadata.nodeRunId=origin.id;
  const cachedRun:Run={...data.runs[2],id:'cache-run',createdAt:time(30),updatedAt:time(36)};
  data.captured!.set(cachedRun.id,structuredClone(data.task.graph));
  data.runs.push(cachedRun);
  data.records.push({...origin,id:'cache-success',runId:cachedRun.id,startedAt:time(31),finishedAt:time(32)});
  return data;
}

test('a current cached result retains proof of the same-goal retry that produced it',()=>{
  const data=cachedRetry();
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'needs_plan');
  assert.equal(detail.issues.find(issue=>issue.id==='failed-attempt')?.state,'resolved');
});

test('a successful return to the previous current version supersedes a known rejection',()=>{
  const data=cachedRetry();
  const previousRun:Run={...data.runs[2],id:'previous-version',createdAt:time(0),updatedAt:time(1)};
  data.runs.push(previousRun);
  data.captured!.set(previousRun.id,structuredClone(data.task.graph));
  Object.assign(data.records[4],{runId:previousRun.id,startedAt:time(0),finishedAt:time(1)});
  data.assets[3].createdAt=time(1);
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'needs_plan');
  assert.equal(detail.issues.find(issue=>issue.id==='failed-attempt')?.state,'resolved');
});

test('a current cached result cannot borrow recovery proof from another goal',()=>{
  const data=cachedRetry();
  data.runs[2].goalId='other';
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'failed');
  assert.equal(detail.resolvedIssueCount,0);
});

function retriedDelegate():ActivityData {
  const data=frozenImages();
  const {goal,delivery}=data.closures!.goal;
  for(const item of goal.acceptance!.items)item.checks=[];
  for(const item of delivery!.items)item.checks=[];
  const failed:Run={...data.runs[0],id:'expert-failure',operation:'delegate',agentTaskId:'expert',parentRunId:'chat',
    status:'failed',createdAt:time(2),updatedAt:time(12),error:'No result was saved'};
  data.runs.splice(1,1,failed,{...failed,id:'expert-retry',status:'succeeded',createdAt:time(14),updatedAt:time(20),error:undefined});
  data.records.shift();
  return data;
}

test('the recorded retry of the same expert task recovers its earlier failed delegate',()=>{
  const data=retriedDelegate();
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'succeeded');
  assert.equal(detail.resolvedIssueCount,1);
  assert.equal(detail.pendingIssueCount,0);
  assert.equal(detail.runs.find(run=>run.id==='expert-failure')?.status,'failed');
  assert.equal(detail.issues.find(issue=>issue.id==='expert-failure')?.message,'No result was saved');
});

for(const [difference,change] of Object.entries({goalId:'different-goal',agentTaskId:'different-expert',updatedAt:time(50)}))
  test(`an expert success with a different ${difference} cannot recover the failure`,()=>{
    const data=retriedDelegate();
    Object.assign(data.runs[2],{[difference]:change});
    const detail=projectActivity(data,data.goals[0]);
    assert.equal(detail.status,'failed');
    assert.equal(detail.resolvedIssueCount,0);
  });

test('an expert retry cannot confirm an earlier unknown delegate submission',()=>{
  const data=retriedDelegate();
  data.runs[1].status='unknown';
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'needs_verification');
  assert.equal(detail.unresolvedSubmission,true);
  assert.equal(detail.resolvedIssueCount,0);
});

test('ready delivery signature survives ordinary coordinator completion and automatic closure',()=>{
  const data=retriedDelegate();
  const closure=data.closures!.goal;
  data.reports.goal=closure.delivery!;
  delete data.closures;
  data.goals[0]={...data.goals[0],status:'working'};
  data.runs[0].status='running';
  const before=projectActivity(data,data.goals[0]);
  assert.match(before.reportSignature!,/^[a-f0-9]{64}$/);
  data.runs[0].status='succeeded';
  data.runs[0].updatedAt=time(42);
  data.task.messages.push({id:'assistant-summary',runId:'chat',role:'assistant',text:'The outputs are ready.',createdAt:time(41),refs:[]});
  data.goals[0].status='completed';
  data.closures={goal:{...closure,closedAt:time(42),goal:data.goals[0]}};
  const closed=projectActivity(data,data.goals[0]);
  assert.equal(closed.status,'succeeded');
  assert.equal(closed.reportSignature,before.reportSignature);
  data.task.graph.nodes[3].data.inputsValues!.prompt={type:'constant',content:'Updated request'};
  assert.notEqual(projectActivity(data,data.goals[0]).reportSignature,closed.reportSignature);
});

test('a different attempt cannot confirm the outcome of an unknown submission',()=>{
  const data=frozenImages();
  data.records[0].status='unknown';
  data.records[0].failure={...rejected,code:'EXECUTION_OUTCOME_UNCONFIRMED',category:'submission_unknown',submission:'unknown',recovery:'verify'};
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'needs_verification');
  assert.equal(detail.unresolvedSubmission,true);
  assert.equal(detail.resolvedIssueCount,0);
  assert.equal(detail.pendingIssueCount,1);
});

test('a late uncertainty receipt remains visible for a request started before stopping',()=>{
  const data=frozenImages();
  data.goals[0].status='stopped';
  data.records[0].status='unknown';
  data.records[0].finishedAt=time(50);
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'interrupted');
  assert.equal(detail.unresolvedSubmission,true);
  assert.equal(detail.issues.find(issue=>issue.id==='failed-attempt')?.state,'open');
});

test('configuration action and an open question count while internal check diagnostics do not',()=>{
  const data=frozenImages();
  data.runs.pop();
  data.records=data.records.slice(0,1);
  const failure:ExecutionFailure={...rejected,code:'MODEL_CREDENTIAL_UNAVAILABLE',category:'configuration',phase:'validation',submission:'not_sent',recovery:'human'};
  data.records[0].failure=failure;
  data.runs[1].failure=failure;
  data.goals[0].questions=[{id:'question',text:'Which version should be exported?',options:[],nodeIds:[],status:'open',createdAt:time(20)}];
  data.events=[{id:'preflight',taskId:'task',runId:'chat',type:'tool.failed',toolName:'update_task_goal',sequence:1,
    createdAt:time(18),problem:{code:'INVALID_ACCEPTANCE',message:'Missing delivery bindings',submission:'not_sent',scope:'scope'}}];
  const detail=projectActivity(data,data.goals[0]);
  assert.equal(detail.status,'needs_input');
  assert.equal(detail.pendingIssueCount,2);
  assert.deepEqual(detail.issues.filter(issue=>issue.needsUserAction).map(issue=>issue.code),['MODEL_CREDENTIAL_UNAVAILABLE']);
  assert.deepEqual(detail.openQuestions.map(question=>question.id),['question']);
});
