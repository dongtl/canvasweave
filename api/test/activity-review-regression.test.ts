import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {projectActivity,redactDiagnostic,type ActivityData} from '../src/activity.js';
import type {DeliveryReport} from '../src/contracts.js';

const time='2026-12-03T00:00:00Z';
function fixture():ActivityData {
  return {task:{id:'p',title:'项目',requirement:'项目',graph:{schemaVersion:2,nodes:[{id:'node',type:'llm',position:{x:0,y:0},data:{label:'文本处理',inputsValues:{prompt:{type:'constant',content:'用户要求'}}}}],edges:[]},revision:0,messages:[],createdAt:time,updatedAt:time},
    goals:[{id:'g',taskId:'p',parentRunId:'chat',requirement:'当前用户目标',status:'completed',plan:[],constraints:[],resumeCount:0,createdAt:time,updatedAt:time}],currentGoalId:'g',
    runs:[{id:'chat',taskId:'p',goalId:'g',operation:'chat',status:'succeeded',inputRevision:0,createdAt:time,updatedAt:time}],records:[],assets:[],events:[],workspaceEvents:[],reports:{}};
}
function report(d:ActivityData,status:DeliveryReport['status']='needs_adjustment') {
  return d.reports.g={goalId:'g',status,acceptanceRevision:1,scopeHash:'scope',requirementsHash:'requirements',requirements:[],issues:[],batches:[],items:[]} as DeliveryReport;
}

test('C1 整个活动详情及诊断摘录不会通过嵌套报告或路径尾部泄露信息',()=>{
  const d=fixture(),r=report(d);const sensitive='api_key=secret-C1 \\server\\private folder\\tail-C1.txt C:\\private folder\\tail-C1.txt /srv/private folder/tail-C1.txt data:image/png;base64,QUFBQQ==';
  r.issues=[{code:'VISUAL_UNCHECKED',message:sensitive}];
  r.items=[{id:'item',description:'检查',status:'not_checked',outputs:[],checks:[],findings:[sensitive]}];
  r.session={id:'session',goalId:'g',scopeHash:'scope',requirementsHash:'r',attempt:1,status:'not_checked',ownerRunId:'chat',batches:[],observations:[],reviews:[{batchId:'b',results:[],notCheckedReason:sensitive}]};
  const serialized=JSON.stringify(projectActivity(d,d.goals[0]));
  for(const forbidden of ['secret-C1','tail-C1','QUFBQQ','private folder'])assert.equal(serialized.includes(forbidden),false,forbidden);
  for(const path of ['\\\\server\\private folder\\tail-C1.txt','/srv/private folder/tail-C1.txt','C:\\private folder\\tail-C1.txt'])assert.equal(redactDiagnostic(path).includes('tail-C1'),false,path);
});

test('I3 同一素材在两个成果中的文本与原图用途互不覆盖，冻结后无关上传不混入',()=>{
  const d=fixture();const source={id:'a',taskId:'p',kind:'source' as const,filename:'a.png',mimeType:'image/png',url:'',version:1,createdAt:time,metadata:{storage:{sha256:'a'.repeat(64)}}};
  d.assets=[source,{...source,id:'first',kind:'generated',nodeId:'direct',metadata:{nodeRunId:'direct-record',executionEvidence:{nodeRunId:'direct-record',submission:'sent',attemptId:'attempt-direct',referenceAssets:[{assetId:'a',version:1,sha256:'a'.repeat(64)}]}}},{...source,id:'second',kind:'generated',nodeId:'derived',metadata:{nodeRunId:'derived-record'}}];
  const base={runId:'chat',taskId:'p',definitionVersion:1,status:'succeeded' as const,startedAt:time};
  d.records=[{...base,id:'direct-record',nodeId:'direct',nodeType:'image.generate',inputs:{references:[{assetId:'a'}]},outputs:{images:[{assetId:'first'}]}},{...base,id:'describe',nodeId:'describe',nodeType:'llm',inputs:{files:[{assetId:'a'}]},outputs:{text:'description'}},{...base,id:'derived-record',nodeId:'derived',nodeType:'image.generate',inputs:{prompt:'description'},outputs:{images:[{assetId:'second'}]}}];
  d.captured=new Map([['chat',{schemaVersion:2,nodes:[{id:'derived',type:'image.generate',position:{x:0,y:0},data:{label:'二次配图',inputsValues:{prompt:{type:'ref',content:['describe','text']}}}}],edges:[]}]]);
  const verify=()=>{const result=projectActivity(d,d.goals[0]);assert.equal(result.sources.find(s=>s.assetId==='a'&&s.outputAssetIds.includes('first'))?.role,'image_input');assert.equal(result.sources.find(s=>s.assetId==='a'&&s.outputAssetIds.includes('second'))?.role,'text_input');};
  verify();d.records.reverse();verify();
  d.closures={g:{closedAt:time,goal:d.goals[0],graph:d.task.graph}};d.assets.push({...source,id:'future',createdAt:'2026-12-04T00:00:00Z'});
  assert.equal(projectActivity(d,d.goals[0]).sources.some(s=>s.assetId==='future'),false);
});

test('I3 安全读取回执只证明查看，不冒充向生成请求提交',()=>{
  const d=fixture();d.assets=[{id:'read',taskId:'p',kind:'source',filename:'read.png',mimeType:'image/png',url:'',version:1,createdAt:time,metadata:{}}];
  d.events=[{id:'viewed',taskId:'p',runId:'chat',sequence:1,type:'tool.completed',toolName:'view_workspace_image',createdAt:time,readAssets:[{assetId:'read',version:1,kind:'image'}]} as any];
  const source=projectActivity(d,d.goals[0]).sources[0];assert.equal(source.role,'read');assert.deepEqual(source.outputAssetIds,[]);
});

test('I4 文本交付显示实际内容、绑定和检查并计入成果',()=>{
  const d=fixture(),r=report(d,'ready');r.items=[{id:'text',description:'文字报告',status:'ready',outputs:[{nodeId:'node',output:'text',value:'交付的完整文字'}],findings:[],checks:[{id:'format',kind:'structural',rule:'count',description:'一份文本',verdict:'passed',findings:[]}]}];
  const result=projectActivity(d,d.goals[0]);assert.equal(result.outputCount,1);assert.equal(result.outputs.length,1);assert.equal(result.outputs[0].nodeId,'node');assert.equal((result.outputs[0] as any).value,'交付的完整文字');assert.equal(result.outputs[0].checks[0].verdict,'passed');
});

test('I5 检查失败不声称提交前，正常等待不算人工问题，同一未知执行不重复计数',()=>{
  const d=fixture(),r=report(d);r.issues=[{code:'VISUAL_CHECK_FAILED',message:'已生成结果需调整'}];
  assert.notEqual(projectActivity(d,d.goals[0]).issues[0].submission,'not_sent');assert.equal((projectActivity(d,d.goals[0]).issues[0] as any).phase,'review');
  d.runs.push({...d.runs[0],id:'execute',operation:'execute',status:'running'});r.status='waiting_run';r.issues=[{code:'EXECUTION_PENDING',message:'等待执行'}];
  assert.equal(projectActivity(d,d.goals[0]).pendingIssueCount,0);
  d.runs[1].status='unknown';r.issues=[{code:'EXECUTION_UNKNOWN',message:'结果尚未核实'}];assert.equal(projectActivity(d,d.goals[0]).pendingIssueCount,1);
});

test('I6 阶段沿最新有效尝试及输入新鲜度，明确 waiting_user 不能显示待规划',()=>{
  const d=fixture();d.goals[0].plan=[{id:'stage',title:'处理资料',nodeIds:['node'],runIds:['old','new'],status:'planned'}];
  d.runs.push({...d.runs[0],id:'old',operation:'execute',status:'failed'},{...d.runs[0],id:'new',operation:'execute',status:'succeeded',createdAt:'2026-12-03T00:01:00Z'});
  d.captured=new Map([['new',structuredClone(d.task.graph)]]);
  let result=projectActivity(d,d.goals[0]);assert.equal(result.stages[0].status,'succeeded');
  d.task.graph.nodes[0].data.config={temperature:0.8};result=projectActivity(d,d.goals[0]);assert.equal(result.stages[0].status,'needs_adjustment');
  d.goals[0].plan=[];d.runs=d.runs.slice(0,1);d.goals[0].status='waiting_user';assert.equal(projectActivity(d,d.goals[0]).status,'needs_input');
});

test('I7 最后交付回复失败不能因提前写 completed 而展示完成',()=>{
  const d=fixture();d.runs[0].status='failed';assert.equal(projectActivity(d,d.goals[0]).status,'failed');assert.equal(projectActivity(d,d.goals[0]).canContinue,false);
});

test('I9 历史复查使用当前有效范围，不能替换成果版本或自动回答开放问题',()=>{
  const d=fixture(),r=report(d,'not_checked');r.batches=[{id:'batch',images:[],assignments:[]}];r.items=[{id:'image',description:'配图',status:'not_checked',checks:[],findings:[],outputs:[{nodeId:'node',output:'images',assetId:'old-image',version:1,mimeType:'image/png'}]}];
  const frozen=structuredClone(r);frozen.scopeHash='historical-scope';d.closures={g:{closedAt:time,goal:structuredClone(d.goals[0]),graph:structuredClone(d.task.graph),delivery:frozen}};
  r.scopeHash='current-scope';let detail=projectActivity(d,d.goals[0]);assert.equal(detail.review?.available,true);assert.equal(detail.review?.scopeHash,'current-scope');
  r.items[0].outputs[0].assetId='new-image';assert.equal(projectActivity(d,d.goals[0]).review?.available,false);
  delete d.closures;r.items[0].outputs[0].assetId='old-image';d.goals[0].status='waiting_user';d.goals[0].questions=[{id:'q',text:'明确需求',options:[],nodeIds:[],status:'open',createdAt:time}];
  assert.equal(projectActivity(d,d.goals[0]).review?.available,false);
});

async function appFixture(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'activity-review-'));const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),workerEnabled:false,internalToken:'local'});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'通用项目'}})).json();
  const chat=async(payload:object)=>(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload}));
  return {app,task,chat};
}

test('I2 模型不能给普通新对话事后补写历史来源，用户显式接续仍可核对',async t=>{
  const {app,task,chat}=await appFixture(t);const first=(await chat({message:'讨论A'})).json().run;await app.store.claimRun(first.id);await app.store.updateGoal(task.id,{parentRunId:first.id,status:'completed'});await app.store.finishRun(first.id,'succeeded');
  const ancestor=(await app.store.workspace(task.id)).goal!;const second=(await chat({message:'独立讨论B'})).json().run;await app.store.claimRun(second.id);
  await assert.rejects(app.store.updateGoal(task.id,{parentRunId:second.id,continuedFromGoalId:ancestor.id}),(e:any)=>e.code==='ACCEPTANCE_AUTHORITY_REQUIRED');
  assert.equal((await app.store.workspace(task.id)).goal!.continuedFromGoalId,undefined);
});

test('I7 最后一轮聊天失败时不冻结讨论为已完成，随后成功可正常关闭',async t=>{
  const {app,task,chat}=await appFixture(t);const first=(await chat({message:'给出讨论结论'})).json().run;await app.store.claimRun(first.id);await app.store.updateGoal(task.id,{parentRunId:first.id,status:'completed'});await app.store.finishRun(first.id,'failed','最后回复未产生');
  let detail=await app.store.activityDetail(task.id,'goal:'+first.goalId);assert.equal(detail.historyFrozen,false);assert.equal(detail.status,'failed');
  const second=(await chat({message:'继续完成这次讨论',expectedGoalId:first.goalId})).json().run;assert.equal(second.goalId,first.goalId);await app.store.claimRun(second.id);await app.store.updateGoal(task.id,{parentRunId:second.id,status:'completed'});await app.store.finishRun(second.id,'succeeded');
  detail=await app.store.activityDetail(task.id,'goal:'+first.goalId);assert.equal(detail.status,'succeeded');assert.equal(detail.historyFrozen,true);
});

test('I1 活动报告使用与权威交付一致的有序新鲜度记录',async t=>{
  const {app,task,chat}=await appFixture(t);const owner=(await chat({message:'整理文本报告'})).json().run;await app.store.claimRun(owner.id);
  let current=(await app.store.getTask(task.id))!;
  const edit=async(operations:object[])=>{const result=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:current.revision,operations}});assert.equal(result.statusCode,200,result.body);current=result.json();};
  await edit([{type:'add_node',node:{id:'text',type:'text.template',position:{x:0,y:0},data:{label:'报告',config:{template:'v1'},inputsValues:{text:{type:'constant',content:'报告'}}}}}]);
  const message=current.messages.find(m=>m.runId===owner.id)!;
  await app.store.updateGoal(task.id,{parentRunId:owner.id,acceptance:{schemaVersion:1,revision:1,sourceMessageIds:[message.id],items:[{id:'report',description:'文字报告',role:'final',mediaType:'text',expectedCount:1,production:'independent',checks:[{id:'count',kind:'structural',rule:'count',description:'一份报告'}]}],bindings:[{itemId:'report',nodeId:'text',output:'text'}]}});
  const execution=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:'text'}})).json();await app.store.claimRun(execution.id);
  await app.store.upsertNodeRun({id:'newer-first',runId:execution.id,taskId:task.id,nodeId:'text',nodeType:'text.template',definitionVersion:1,status:'succeeded',inputs:{text:'报告'},config:{template:'v1'},outputs:{text:'新报告'},startedAt:'2026-12-03T00:02:00Z'});
  await app.store.upsertNodeRun({id:'old-late',runId:execution.id,taskId:task.id,nodeId:'text',nodeType:'text.template',definitionVersion:1,status:'succeeded',inputs:{text:'报告'},config:{template:'v1'},outputs:{text:'旧报告'},startedAt:'2026-12-03T00:01:00Z'});
  await app.store.finishRun(execution.id,'succeeded');
  let expected=await app.store.deliveryReport(task.id);let actual=(await app.store.activityDetail(task.id,'goal:'+owner.goalId)).delivery!;assert.deepEqual(actual.items,expected.items);
  assert.equal(expected.items[0].outputs[0].value,'新报告');
  await edit([{type:'update_node',id:'text',data:{config:{template:'v2'}}}]);
  expected=await app.store.deliveryReport(task.id);actual=(await app.store.activityDetail(task.id,'goal:'+owner.goalId)).delivery!;assert.equal(actual.status,expected.status);assert.deepEqual(actual.issues,expected.issues);
});

test('I3 读取回执验证实际素材身份并持久化，不能跨项目或伪造哈希',async t=>{
  const {app,task,chat}=await appFixture(t);const run=(await chat({message:'查看素材'})).json().run;await app.store.claimRun(run.id);
  await app.store.insertAsset({id:'read-asset',taskId:task.id,kind:'source',filename:'read.png',mimeType:'image/png',version:1,url:'',metadata:{storage:{sha256:'a'.repeat(64)}},createdAt:time});
  const emit=(payload:object)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${run.id}/events`,headers:{'x-internal-token':'local'},payload});
  const event={id:'read-event',type:'tool.completed',toolName:'view_workspace_image',readAssets:[{assetId:'read-asset',version:1,sha256:'a'.repeat(64),kind:'image'}]};
  assert.equal((await emit(event)).statusCode,200);assert.equal((await app.store.activityDetail(task.id,'goal:'+run.goalId)).sources[0].role,'read');
  assert.equal((await emit({...event,id:'wrong-hash',readAssets:[{...event.readAssets[0],sha256:'b'.repeat(64)}]})).statusCode,400);
  assert.equal((await emit({...event,id:'not-owned',readAssets:[{...event.readAssets[0],assetId:'other-project'}]})).statusCode,400);
  assert.equal((await emit({...event,id:'wrong-tool',toolName:'list_workspace_files'})).statusCode,400);
});

async function reviewFixture(t:test.TestContext) {
  const f=await appFixture(t);const {app,task,chat}=f;const owner=(await chat({message:'制作本次要求的配图'})).json().run;await app.store.claimRun(owner.id);
  const current=(await app.store.getTask(task.id))!;
  const edited=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:current.revision,operations:[{type:'add_node',node:{id:'image',type:'image.generate',position:{x:0,y:0},data:{label:'配图',inputsValues:{prompt:{type:'constant',content:'配图'}}}}}]}});assert.equal(edited.statusCode,200,edited.body);
  const message=current.messages.find(m=>m.runId===owner.id)!;
  await app.store.updateGoal(task.id,{parentRunId:owner.id,acceptance:{schemaVersion:1,revision:1,sourceMessageIds:[message.id],items:[{id:'image',description:'本次配图',role:'final',mediaType:'image',expectedCount:1,production:'independent',checks:[{id:'visual',kind:'visual',scope:'output',description:'符合用户要求'}]}],bindings:[{itemId:'image',nodeId:'image',output:'images'}]}});
  const execution=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:'image'}})).json();await app.store.claimRun(execution.id);
  await app.store.insertAsset({id:'review-output',taskId:task.id,kind:'generated',nodeId:'image',filename:'result.png',mimeType:'image/png',version:1,url:'',metadata:{storage:{sha256:'a'.repeat(64)}},createdAt:time});
  await app.store.upsertNodeRun({id:'review-node-run',runId:execution.id,taskId:task.id,nodeId:'image',nodeType:'image.generate',definitionVersion:1,status:'succeeded',inputs:{prompt:'配图'},outputs:{images:[{assetId:'review-output',version:1}]},startedAt:time});await app.store.finishRun(execution.id,'succeeded');await app.store.finishRun(owner.id,'succeeded');
  for(const run of await app.store.listRuns(task.id))if(run.operation==='resume'&&run.status==='queued'){await app.store.claimRun(run.id);await app.store.finishRun(run.id,'succeeded');}
  await app.store.stopGoal(task.id,owner.goalId);const report=await app.store.deliveryReport(task.id);
  return {...f,owner,report};
}

test('I9 显式复查固定范围和模式，只创建受保护的审阅对话，重复请求幂等',async t=>{
  const {app,task,chat,owner,report}=await reviewFixture(t);
  const request={message:'只检查已有配图，补查未检查项，不生成或修改图片。',continuedFromGoalId:owner.goalId,requestId:'review',reviewRequest:{goalId:owner.goalId,scopeHash:report.scopeHash,mode:'missing_only'}};
  const before=(await app.store.listRuns(task.id)).length;
  assert.equal((await chat({...request,reviewRequest:{...request.reviewRequest,scopeHash:'outdated'}})).statusCode,409);
  assert.equal((await app.store.listRuns(task.id)).length,before);
  const response=await chat(request);assert.equal(response.statusCode,200,response.body);const run=response.json().run;
  assert.equal(run.deliveryReview.mode,'missing_only');assert.equal(run.deliveryReview.sourceGoalId,owner.goalId);
  assert.equal((await chat(request)).json().run.id,run.id);assert.equal((await app.store.listRuns(task.id)).length,before+1);
  assert.deepEqual((await app.store.workspace(task.id)).goal!.acceptance!.sourceMessageIds.length,2);
  await app.store.claimRun(run.id);
  await assert.rejects(app.store.createInternalRun({id:'forbidden-execute',taskId:task.id,operation:'execute',scope:'node',nodeId:'image',status:'queued',parentRunId:run.id,inputRevision:0,createdAt:time,updatedAt:time},'forbidden-execute',(await app.store.getTask(task.id))!.revision),(e:any)=>e.code==='REVIEW_ONLY');
  await assert.rejects(app.store.startDeliverySession(task.id,{parentRunId:run.id,requestKind:'user_review',reviewMode:'full'}),(e:any)=>e.code==='ACTIVITY_SCOPE_CHANGED');
  const current=(await app.store.getTask(task.id))!;await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:current.revision,operations:[{type:'update_node',id:'image',data:{inputsValues:{prompt:{type:'constant',content:'changed'}}}}]}});
  await assert.rejects(app.store.startDeliverySession(task.id,{parentRunId:run.id,requestKind:'user_review',reviewMode:'missing_only'}),(e:any)=>e.code==='ACTIVITY_SCOPE_CHANGED');
});
