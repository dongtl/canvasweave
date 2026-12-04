import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createApp} from '../src/app.js';

const headers={'x-internal-token':'local'};
const longText='原始资料与完整要求。'.repeat(12000)+'【最后一条要求必须保留】';
async function fixture(t:test.TestContext){
 const dir=await mkdtemp(join(tmpdir(),'content-length-'));
 const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
 t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true});});
 const created=await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'初始要求'}});
 assert.equal(created.statusCode,200,created.body);
 const task=created.json();
 const post=(path:string,payload:unknown)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/${path}`,headers,payload});
 return{app,task,post};
}

test('long Chinese requirements, chat and assistant replies are stored in full',async t=>{
 const{app,task,post}=await fixture(t);
 const created=await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:longText}});
 assert.equal(created.statusCode,200);assert.equal(created.json().requirement,longText);
 const reply=await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:longText}});
 assert.equal(reply.statusCode,200);assert.equal(reply.json().run.message,longText);
 const saved=(await app.store.getTask(task.id))!;
 assert.equal(saved.messages.at(-1)?.text,longText);
 const answer=await post('actions',{expectedRevision:saved.revision,message:{text:longText,runId:reply.json().run.id}});
 assert.equal(answer.statusCode,200);assert.equal(answer.json().messages.at(-1).text,longText);
 const roundTrip=(await app.store.getTask(task.id))!;
 assert.equal(roundTrip.messages.at(-1)?.text,longText);
});

test('goal, expert instructions, steering, findings and workspace entries retain full text',async t=>{
 const{app,task,post}=await fixture(t);
 const chat=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:longText}})).json().run;
 const goal=await post('goal',{parentRunId:chat.id,requirement:longText});
 assert.equal(goal.statusCode,200);assert.equal(goal.json().requirement,longText);
 const delegated=await post('agent-tasks',{requestId:'long',parentRunId:chat.id,role:'review',title:'完整审阅',instructions:longText,context:longText});
 assert.equal(delegated.statusCode,200);
 const{agentTask,run}=delegated.json();
 assert.equal(agentTask.instructions,longText);assert.equal(agentTask.context,longText);
 const steering=await post(`agent-tasks/${agentTask.id}/control`,{action:'steer',message:longText});
 assert.equal(steering.statusCode,200);assert.equal(steering.json().agentTask.steering.at(-1),longText);
 await app.store.claimRun(run.id);
 const result=await post(`agent-tasks/${agentTask.id}/result`,{runId:run.id,summary:longText});
 assert.equal(result.statusCode,200);assert.equal(result.json().summary,longText);
 const entry=await post('workspace/entries',{kind:'fact',title:'完整事实',content:longText});
 assert.equal(entry.statusCode,200);assert.equal(entry.json().content,longText);
 const workspace=await app.store.workspace(task.id);
 assert.equal(workspace.agentTasks[0].summary,longText);assert.equal(workspace.entries[0].content,longText);
});

test('long streamed response text is retained while malformed text is rejected',async t=>{
 const{app,task,post}=await fixture(t);
 const chat=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'开始'}})).json().run;
 const event=await post(`runs/${chat.id}/events`,{id:'long-text',type:'text.delta',text:longText});
 assert.equal(event.statusCode,200);assert.equal(event.json().text,longText);
 assert.equal((await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:{text:'not a string'}}})).statusCode,400);
 assert.equal((await post('agent-tasks',{requestId:'invalid',parentRunId:chat.id,role:'review',title:'审阅',instructions:'要求',context:{bad:true}})).statusCode,400);
});

test('JSON transport limit returns explicit 413 and does not crop or enqueue oversized text',async t=>{
 const{app,task}=await fixture(t);
 const reply=await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'中'.repeat(400000)}});
 assert.equal(reply.statusCode,413);assert.equal(reply.json().error.code,'REQUEST_BODY_TOO_LARGE');
 assert.match(reply.json().error.message,/传输/);
 assert.equal((await app.store.getTask(task.id))?.messages.length,0);
 assert.equal((await app.store.listRuns(task.id)).length,0);
});
