import test from 'node:test';
import assert from 'node:assert/strict';
import {projectActivity, activityGroups, redactDiagnostic} from '../src/activity.js';
import type {ActivityData} from '../src/activity.js';
import {projectGoal,linkExecution} from '../src/conversation-state.js';

const time='2026-12-03T00:00:00Z';
function fixture():ActivityData {
  const goal={id:'g',taskId:'p',parentRunId:'chat',requirement:'按本次指令制作图片',status:'completed',plan:[],constraints:[],resumeCount:0,createdAt:time,updatedAt:time};
  return {task:{id:'p',title:'项目',requirement:'项目',graph:{schemaVersion:2,nodes:[],edges:[]},revision:0,messages:[],createdAt:time,updatedAt:time},
    goals:[goal],currentGoalId:'g',assets:[],records:[],events:[],workspaceEvents:[],
    runs:[{id:'chat',taskId:'p',goalId:'g',operation:'chat',status:'succeeded',inputRevision:0,createdAt:time,updatedAt:time}],
    reports:{g:{goalId:'g',acceptanceRevision:1,scopeHash:'scope',requirementsHash:'req',status:'ready',issues:[],items:[],batches:[],requirements:[]}}};
}
test('一个用户目标汇总对话、执行、跟进与子任务',()=>{
  const d=fixture();
  for(const [id,operation] of [['execution','execute'],['followup','resume'],['child','delegate']] as const)d.runs.push({...d.runs[0],id,operation,parentRunId:'chat'});
  assert.equal(activityGroups(d).length,1);
  const result=projectActivity(d,d.goals[0]);
  assert.equal(result.runs.length,4);assert.equal(result.status,'succeeded');
});

test('stage title origins distinguish system fallbacks from authored plans with identical wording',()=>{
 const d=fixture();assert.equal(projectActivity(d,d.goals[0]).stages[0].titleSource,'system');
 d.goals[0].plan=[{id:'custom',title:'理解与沟通'}];assert.equal(projectActivity(d,d.goals[0]).stages[0].titleSource,'plan');
 d.goals[0].plan=[{id:'untitled'}];assert.equal(projectActivity(d,d.goals[0]).stages[0].titleSource,'system');
});

test('synthesized whole-flow titles retain system origin through goal normalization without translating authored same-name steps',()=>{
 const d=fixture();const run={...d.runs[0],id:'execution',operation:'execute' as const,scope:'all' as const,status:'queued' as const};d.runs.push(run);
 linkExecution(d.goals[0],run,d.task);const goal=projectGoal(d.goals[0],d.task,d.runs,new Map());
 assert.equal(projectActivity({...d,goals:[goal]},goal).stages[0].titleSource,'system');
 d.goals[0].plan=[{id:'custom',title:'运行工作流'}];assert.equal(projectActivity(d,d.goals[0]).stages[0].titleSource,'plan');
 d.task.graph.nodes.push({id:'custom-node',type:'text.template',position:{x:0,y:0},data:{label:'运行工作流'}});
 const customGoal={...d.goals[0],plan:[]},customRun={...run,id:'node-execution',scope:'node' as const,nodeId:'custom-node'};linkExecution(customGoal,customRun,d.task);
 assert.equal(projectActivity({...d,runs:[...d.runs,customRun]},customGoal).stages[0].titleSource,'plan');
});
test('未知提交不会被后续回复成功覆盖；停止仍保留未知警示',()=>{
  const d=fixture();d.runs.push({...d.runs[0],id:'external',operation:'execute',status:'unknown'});
  assert.equal(projectActivity(d,d.goals[0]).status,'needs_verification');
  d.goals[0].status='stopped';const result=projectActivity(d,d.goals[0]);
  assert.equal(result.status,'interrupted');assert.equal(result.unresolvedSubmission,true);
});

test('local failure preserves durable not-sent diagnosis instead of synthesizing external submission uncertainty',()=>{
 const d=fixture();const failure={schemaVersion:1,code:'LOCAL_RESOURCE_MISSING',category:'dependency',phase:'execution',submission:'not_sent',recovery:'repair',message:'Required local resource missing'} as const;
 d.goals[0].status='failed';d.runs[0].status='failed';d.runs[0].failure=failure;
 const result=projectActivity(d,d.goals[0]);assert.equal(result.unresolvedSubmission,false);assert.equal(result.issues.find(i=>i.runId==='chat')?.submission,'not_sent');assert.equal(result.issues.find(i=>i.runId==='chat')?.code,failure.code);
});
test('运行完成而检查失败或缺项不能宣告任务完成',()=>{
  const d=fixture();d.reports.g.status='needs_adjustment';assert.equal(projectActivity(d,d.goals[0]).status,'needs_adjustment');
  d.reports.g.status='not_checked';assert.equal(projectActivity(d,d.goals[0]).status,'not_checked');
});
test('ready 但 Goal 未关闭时明确显示结果就绪',()=>{
  const d=fixture();d.goals[0].status='working';assert.equal(projectActivity(d,d.goals[0]).status,'ready');
});
test('未答问题与正在进行的工作可并存',()=>{
  const d=fixture();d.goals[0].status='working';d.runs[0].status='running';
  d.goals[0].questions=[{id:'q',text:'需要保留哪些内容？',options:[],nodeIds:[],status:'open',createdAt:time}];
  const result=projectActivity(d,d.goals[0]);assert.equal(result.status,'running');assert.equal(result.openQuestions.length,1);
  assert.equal(result.pendingIssueCount,1);
  d.runs[0].status='succeeded';assert.equal(projectActivity(d,d.goals[0]).status,'needs_input');
});
test('纯讨论明确结束后，较早的失败保留历史但不覆盖本次完成',()=>{
  const d=fixture();d.reports={};d.runs.unshift({...d.runs[0],id:'old',status:'failed',error:'此前回复失败'});
  assert.equal(projectActivity(d,d.goals[0]).status,'succeeded');
});
test('历史独立运行只按真实父子关系汇总',()=>{
  const d=fixture();d.runs.push({...d.runs[0],id:'legacy',goalId:undefined},{...d.runs[0],id:'legacy-child',goalId:undefined,parentRunId:'legacy'}, {...d.runs[0],id:'unrelated',goalId:undefined});
  const groups=activityGroups(d);assert.equal(groups.length,3);
  assert.equal(projectActivity(d,undefined,d.runs.find(r=>r.id==='legacy')).runs.length,2);
});
test('缺失工具失败原因如实保留，不因同回合成功而标已处理',()=>{
  const d=fixture();d.events.push({id:'error',taskId:'p',runId:'chat',type:'tool.failed',toolName:'run_nodes',toolCallId:'call',sequence:1,createdAt:time});
  const result=projectActivity(d,d.goals[0]);assert.equal(result.issues.length,1);assert.equal(result.issues[0].state,'unconfirmed');
  assert.match(result.issues[0].message,/未保存|不足/);
});
test('另一个未结束目标存在时，历史制作不可用',()=>{
  const d=fixture();d.goals.push({...d.goals[0],id:'b',status:'waiting_user'});d.currentGoalId='b';
  const result=projectActivity(d,d.goals[0]);assert.equal(result.canContinue,false);assert.match(result.continueBlockedReason!,/未结束/);
});
test('诊断过滤令牌、路径与图像数据',()=>{
  const result=redactDiagnostic('Bearer secret123 api_key=key123 C:\\Users\\person\\.env data:image/png;base64,AAAA /home/user/.env');
  for(const secret of ['secret123','key123','person','AAAA','/home/user'])assert.equal(result.includes(secret),false);
});
test('模型漏填计划运行关联时，已成功且有效的节点记录可证明对应阶段完成',()=>{
  const d=fixture();const node={id:'image',type:'image.generate',position:{x:0,y:0},data:{label:'配图'}};d.task.graph.nodes=[node];
  d.goals[0].plan=[{id:'make',title:'制作配图',nodeIds:['image'],runIds:[],status:'planned'}];d.runs[0].operation='execute';
  d.records=[{id:'nr',runId:'chat',taskId:'p',nodeId:'image',nodeType:'image.generate',definitionVersion:1,status:'succeeded',inputs:{},outputs:{},startedAt:time}];
  const captured=new Map([['chat',structuredClone(d.task.graph)]]);
  let result=projectGoal(d.goals[0],d.task,d.runs,captured,d.records);assert.equal((result.plan[0] as any).status,'succeeded');
  d.records[0].status='skipped';result=projectGoal(d.goals[0],d.task,d.runs,captured,d.records);assert.equal((result.plan[0] as any).status,'planned');
  d.records[0].status='failed';d.records[0].finishedAt='2026-12-03T00:03:00Z';
  d.records.push({...d.records[0],id:'newer-attempt',status:'succeeded',startedAt:'2026-12-03T00:01:00Z',finishedAt:'2026-12-03T00:02:00Z'});
  result=projectGoal(d.goals[0],d.task,d.runs,captured,d.records);assert.equal((result.plan[0] as any).status,'succeeded');
  d.records[0].status='succeeded';d.task.graph.nodes[0].data={label:'配图',prompt:'后续已修改'} as any;
  result=projectGoal(d.goals[0],d.task,d.runs,captured,d.records);assert.notEqual((result.plan[0] as any).status,'succeeded');
});

test('grouped steps distinguish partial node evidence from complete legacy execution',()=>{
  const d=fixture(), goal=d.goals[0], run=d.runs[0];
  d.task.graph.nodes=['a','b'].map(id=>({id,type:'output',position:{x:0,y:0},data:{label:id}}));
  run.operation='execute';run.scope='all';
  goal.plan=[{id:'both',title:'Both',nodeIds:['a','b'],runIds:[run.id]}];
  const captured=new Map([[run.id,structuredClone(d.task.graph)]]);
  const status=()=>(projectGoal(goal,d.task,d.runs,captured,d.records).plan[0] as {status:string}).status;
  assert.equal(status(),'succeeded','legacy full run covered both required nodes');
  run.scope='node';run.nodeId='a';
  assert.notEqual(status(),'succeeded','a node-only legacy run cannot cover b');
  run.scope='all';
  const a={id:'a',runId:run.id,taskId:'p',nodeId:'a',nodeType:'output',definitionVersion:1,status:'succeeded' as const,inputs:{},startedAt:time};
  d.records.push(a);
  assert.notEqual(status(),'succeeded','partial modern evidence cannot establish both outputs');
  d.records.push({...a,id:'b',nodeId:'b',status:'unknown'});
  assert.equal(status(),'unknown');
  d.records[1].status='running';
  assert.equal(status(),'running');
  d.records[1].status='succeeded';
  d.records[0].stale=true;
  assert.equal(status(),'needs_adjustment');
});

test('a completed conditional workflow allows its inactive branch to be skipped',()=>{
  const d=fixture(), goal=d.goals[0], run=d.runs[0];
  d.task.graph.nodes=['gate','yes','no'].map(id=>({id,type:id==='gate'?'condition':'output',position:{x:0,y:0},data:{label:id}}));
  d.task.graph.edges=[{sourceNodeID:'gate',sourcePortID:'true',targetNodeID:'yes'},{sourceNodeID:'gate',sourcePortID:'false',targetNodeID:'no'}];
  run.operation='execute';run.scope='all';
  linkExecution(goal,run,d.task);
  const captured=new Map([[run.id,structuredClone(d.task.graph)]]);
  d.records=d.task.graph.nodes.map(node=>({id:node.id,runId:run.id,taskId:d.task.id,nodeId:node.id,nodeType:node.type,
    definitionVersion:1,status:node.id==='no'?'skipped':'succeeded',inputs:{},outputs:node.id==='gate'?{value:true}:{},startedAt:time}));
  const status=()=>(projectGoal(goal,d.task,d.runs,captured,d.records).plan[0] as {status:string}).status;
  assert.equal(status(),'succeeded');
  run.status='interrupted';
  assert.equal(status(),'interrupted');
  run.status='succeeded';
  goal.plan=[{id:'specific',title:'Produce the other output',nodeIds:['no'],runIds:[run.id]}];
  assert.equal(status(),'planned','skipping an explicitly required individual output does not produce it');
});

test('overlapping executions use the latest started attempt for the same required node',()=>{
  const d=fixture(), goal=d.goals[0], earlier=d.runs[0];
  d.task.graph.nodes=[{id:'image',type:'image.generate',position:{x:0,y:0},data:{label:'Image'}}];
  earlier.operation='execute';earlier.nodeId='image';earlier.scope='node';earlier.status='failed';
  const later={...earlier,id:'other-run',createdAt:'2026-12-03T00:01:00Z',status:'succeeded' as const};
  d.runs.push(later);
  const captures=new Map(d.runs.map(run=>[run.id,d.task.graph]));
  goal.plan=[{id:'produce',title:'Current image',nodeIds:['image'],runIds:[earlier.id,later.id]}];
  const record={id:'attempt1',runId:later.id,taskId:d.task.id,nodeId:'image',nodeType:'image.generate',
    definitionVersion:1,status:'succeeded' as const,inputs:{},startedAt:'2026-12-03T00:02:00Z'};
  d.records=[record,{...record,id:'attempt2',runId:earlier.id,status:'failed',startedAt:'2026-12-03T00:03:00Z'}];
  assert.equal((projectGoal(goal,d.task,d.runs,captures,d.records).plan[0] as {status:string}).status,'failed');
});
