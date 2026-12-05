import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';

async function setup(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'activity-life-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'通用项目'}})).json();
  const path=`/api/tasks/${task.id}`;
  const chat=(payload:object)=>app.inject({method:'POST',url:path+'/chat',payload});
  const run=(await chat({message:'讨论当前方案'})).json().run;
  assert(await app.store.claimRun(run.id));
  await app.store.updateGoal(task.id,{parentRunId:run.id,status:'completed'});
  await app.store.finishRun(run.id,'succeeded');
  const goal=(await app.store.workspace(task.id)).goal!;
  return {app,task,path,chat,goal};
}

for(const operation of ['chat','resume'] as const)test(`queued ${operation} must finish before the current coordinator can complete the goal`,async t=>{
  const {app,task,chat}=await setup(t);
  const owner=(await chat({message:'核实当前任务'})).json().run;
  assert(await app.store.claimRun(owner.id));
  const next=operation==='chat'?(await chat({message:'补充要求',expectedGoalId:owner.goalId})).json().run:
    {...owner,id:owner.id+'-followup',parentRunId:owner.id,operation,status:'queued' as const};
  if(operation==='resume')await app.store.createRun(next);
  await assert.rejects(app.store.updateGoal(task.id,{parentRunId:owner.id,status:'completed'}),
    (error:any)=>error.code==='GOAL_NOT_READY');
  await app.store.finishRun(owner.id,'succeeded');
  assert(await app.store.claimRun(next.id),'Follow-up must remain runnable');
  await app.store.updateGoal(task.id,{parentRunId:next.id,status:'completed'});
  await app.store.finishRun(next.id,'succeeded');
  assert.equal((await app.store.workspace(task.id)).goal!.status,'completed');
});
test('关闭的任务冻结交付依据，后来画布变化不改写历史',async t=>{
  const {app,task,path,goal}=await setup(t);
  const before=await app.store.activityDetail(task.id,'goal:'+goal.id);assert.equal(before.historyFrozen,true);
  const current=(await app.store.getTask(task.id))!;
  assert.equal((await app.inject({method:'PATCH',url:path+'/graph',payload:{expectedRevision:current.revision,operations:[{type:'add_node',node:{id:'img',type:'image.generate',position:{x:0,y:0},data:{label:'后续编辑'}}}]}})).statusCode,200);
  const after=await app.store.activityDetail(task.id,'goal:'+goal.id);assert.equal(after.status,'succeeded');assert.equal(after.currentInputsChanged,false);
});
test('历史继续不会错绑另一个未结束目标，原子拒绝后消息不入库',async t=>{
  const {app,task,chat,goal}=await setup(t);await chat({message:'另一个任务'});
  const before=(await app.store.getTask(task.id))!;
  const response=await chat({message:'从旧任务继续',continuedFromGoalId:goal.id,requestId:'history-conflict'});
  assert.equal(response.statusCode,409,response.body);assert.equal(response.json().error.code,'ACTIVITY_CONFLICT');
  assert.equal((await app.store.getTask(task.id))!.messages.length,before.messages.length);
});
test('明确从已完成任务继续创建新 Goal，重复消息幂等',async t=>{
  const {app,task,chat,goal}=await setup(t);
  const payload={message:'修改之前的成果',continuedFromGoalId:goal.id,requestId:'continue-completed'};
  const first=await chat(payload);assert.equal(first.statusCode,200,first.body);
  const current=(await app.store.workspace(task.id)).goal!;
  assert.notEqual(current.id,goal.id);assert.equal(current.continuedFromGoalId,goal.id);
  const second=await chat(payload);assert.equal(second.statusCode,200,second.body);assert.equal(second.json().run.id,first.json().run.id);
  assert.equal((await app.store.listActivities(task.id)).activities.length,2);
});
test('历史来源必须属于当前项目',async t=>{
  const {app,chat}=await setup(t);
  const response=await chat({message:'继续',continuedFromGoalId:'another-project-goal'});
  assert.equal(response.statusCode,404,response.body);
});
test('从历史继续的纯讨论仍可完成，不强制要求新的图片交付',async t=>{
  const {app,task,chat,goal}=await setup(t);
  const run=(await chat({message:'只解释之前的结果，不制作图片',continuedFromGoalId:goal.id})).json().run;
  assert(await app.store.claimRun(run.id));
  await app.store.updateGoal(task.id,{parentRunId:run.id,status:'completed'});
  await app.store.finishRun(run.id,'succeeded');
  assert.equal((await app.store.workspace(task.id)).goal!.status,'completed');
});
test('从当前详情补充的指令绑定目标，不能在另一目标中受理',async t=>{
  const {app,task,chat,goal}=await setup(t);await chat({message:'新的目标'});
  const before=(await app.store.getTask(task.id))!.messages.length;
  const response=await chat({message:'给原目标的补充',expectedGoalId:goal.id});
  assert.equal(response.statusCode,409);assert.equal((await app.store.getTask(task.id))!.messages.length,before);
});
test('图像目标的历史接续仍保留交付约束，不能靠空清单宣告完成',async t=>{
  const {app,task,path,chat}=await setup(t);
  const owner=(await chat({message:'生成图片'})).json().run;assert(await app.store.claimRun(owner.id));
  const current=(await app.store.getTask(task.id))!;
  await app.inject({method:'PATCH',url:path+'/graph',payload:{expectedRevision:current.revision,operations:[{type:'add_node',node:{id:'image',type:'image.generate',position:{x:0,y:0},data:{label:'配图'}}}]}});
  await app.store.updateGoal(task.id,{parentRunId:owner.id,plan:[{id:'picture',title:'制作图像',nodeIds:['image'],runIds:[],status:'planned'}]});
  const imageGoal=(await app.store.workspace(task.id)).goal!;
  await app.store.stopGoal(task.id);await app.store.finishRun(owner.id,'interrupted');
  const continuation=(await chat({message:'继续',continuedFromGoalId:imageGoal.id})).json().run;assert(await app.store.claimRun(continuation.id));
  await assert.rejects(app.store.updateGoal(task.id,{parentRunId:continuation.id,status:'completed'}),(error:any)=>error.code==='DELIVERY_NOT_READY');
});
test('旧详情的停止操作不能误停新目标',async t=>{
  const {app,task,path,chat,goal}=await setup(t);await chat({message:'另一窗口开启的新目标'});
  const current=(await app.store.workspace(task.id)).goal!;
  const response=await app.inject({method:'POST',url:path+'/goal/stop',payload:{expectedGoalId:goal.id}});
  assert.equal(response.statusCode,409);assert.equal((await app.store.workspace(task.id)).goal!.id,current.id);assert.equal((await app.store.workspace(task.id)).goal!.status,'active');
});
test('已停止但仍有未知请求的记录仍出现在需你处理筛选中',async t=>{
  const {app,task,chat}=await setup(t);const run=(await chat({message:'核实服务结果'})).json().run;
  assert(await app.store.claimRun(run.id));await app.store.finishRun(run.id,'unknown');await app.store.stopGoal(task.id);
  const result=await app.store.listActivities(task.id,{status:'attention'});assert(result.activities.some(a=>a.goalId===run.goalId));
});
test('协调回复尚未结束时，提前写出的 completed 不能切断后续补充或放开历史继续',async t=>{
  const {app,task,chat,goal:previous}=await setup(t);const owner=(await chat({message:'当前讨论'})).json().run;assert(await app.store.claimRun(owner.id));
  await app.store.updateGoal(task.id,{parentRunId:owner.id,status:'completed'});
  const current=(await app.store.workspace(task.id)).goal!;
  const view=await app.store.activityDetail(task.id,'goal:'+current.id);assert.equal(view.canStop,true);assert.equal(view.canContinue,false);
  assert.equal((await app.store.activityDetail(task.id,'goal:'+previous.id)).canContinue,false);
  const next=await chat({message:'补充当前讨论',expectedGoalId:current.id});assert.equal(next.statusCode,200,next.body);assert.equal(next.json().run.goalId,current.id);
});
test('运行中停止后立即开启新目标，原停止记录仍有冻结证据',async t=>{
  const {app,task,chat}=await setup(t);const owner=(await chat({message:'运行中的任务'})).json().run;assert(await app.store.claimRun(owner.id));
  const stopped=(await app.store.workspace(task.id)).goal!;await app.store.stopGoal(task.id,stopped.id);
  assert.equal((await app.store.activityDetail(task.id,'goal:'+stopped.id)).historyFrozen,true);
  const next=await chat({message:'继续旧记录',continuedFromGoalId:stopped.id});assert.equal(next.statusCode,200,next.body);
  await app.store.finishRun(owner.id,'interrupted');assert.equal((await app.store.activityDetail(task.id,'goal:'+stopped.id)).status,'interrupted');
});
test('已权威关闭的完成记录收到停止请求时保持完成状态',async t=>{
  const {app,task,goal}=await setup(t);await app.store.stopGoal(task.id,goal.id);
  assert.equal((await app.store.workspace(task.id)).goal!.status,'completed');
});
