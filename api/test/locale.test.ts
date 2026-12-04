import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createApp} from '../src/app.js';
import {ApiError} from '../src/domain.js';
import {Store} from '../src/store.js';
import {mockAgentHttp} from './helpers/agent-http.js';

async function fixture(t:test.TestContext,agent=false) {
  const dir=await mkdtemp(join(tmpdir(),'media-locale-'));
  const app=await createApp({databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false,
    internalToken:'locale-test',...(agent?{agentUrl:'http://offline'}:{})});
  t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Keep the source 中文 unchanged'}})).json();
  const chat=(payload:unknown,headers:Record<string,string>={})=>app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload,headers});
  const post=(path:string,payload:unknown)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/${path}`,headers:{'x-internal-token':'locale-test'},payload});
  return {app,dir,task,chat,post};
}

test('chat validates and canonicalizes locale while keeping legacy requests unset',async t=>{
  const {app,task,chat}=await fixture(t);
  for(const [locale,want] of [['en','en'],['en-US','en'],['EN-gb','en'],['zh','zh-CN'],['zh-TW','zh-CN'],['zh-Hans-CN','zh-CN']]) {
    const result=await chat({message:'原始内容',locale});
    assert.equal(result.statusCode,200,result.body);
    assert.equal(result.json().run.locale,want);
    assert.equal((await app.store.getSnapshot(result.json().run.id))!.run.locale,want);
  }
  const legacy=await chat({message:'legacy'}, {'accept-language':'en-US'});
  assert.equal(legacy.statusCode,200,legacy.body);
  assert.equal(legacy.json().run.locale,undefined,'Accept-Language does not rewrite legacy chat intent');
  for(const locale of ['fr','english','en--US','zh_CN','',null,42,[],{}]) {
    const result=await chat({message:'invalid',locale});
    assert.equal(result.statusCode,400,JSON.stringify({locale,response:result.json()}));
    assert.equal(result.json().error.code,'INVALID_LOCALE');
  }
  assert.equal((await app.store.getTask(task.id))!.messages.at(0)!.text,'原始内容');
  assert.equal((await app.store.listRuns(task.id)).length,7);
});

test('locale belongs to durable chat identity, including concurrent retry and restart',async t=>{
  const {app,dir,task,chat}=await fixture(t);
  const input={requestId:'same-intent',message:'Keep 原文',locale:'en-US'};
  const [first,retry]=await Promise.all([chat(input),chat({...input,locale:'en'})]);
  assert.equal(first.statusCode,200,first.body);assert.equal(retry.statusCode,200,retry.body);
  assert.equal(first.json().run.id,retry.json().run.id);
  for(const changed of [{...input,locale:'zh-CN'},{requestId:input.requestId,message:input.message}]) {
    const conflict=await chat(changed,{'accept-language':'en'});
    assert.equal(conflict.statusCode,409,conflict.body);
    assert.equal(conflict.json().error.code,'IDEMPOTENCY_CONFLICT');
  }
  assert.equal((await app.store.getTask(task.id))!.messages.length,1);
  assert.equal((await app.store.listRuns(task.id)).length,1);
  await app.close();
  const reopened=await Store.open({databasePath:join(dir,'db.sqlite')});
  try {
    assert.equal((await reopened.admitChat(task.id,{...input,locale:'en'})).run.id,first.json().run.id);
    await assert.rejects(reopened.admitChat(task.id,{...input,locale:'zh-CN'}),/消息编号/);
  }finally{await reopened.close();}
});

test('delegation, steering attempts, execution and coordinator resumes inherit captured parent locale',async t=>{
  const {app,task,chat,post}=await fixture(t);
  const parent=(await chat({message:'Coordinate in English',locale:'en'})).json().run;
  await app.store.claimRun(parent.id);
  const childResponse=await post('agent-tasks',{requestId:'delegate',parentRunId:parent.id,role:'general',title:'Check',instructions:'分析中文材料'});
  assert.equal(childResponse.statusCode,200,childResponse.body);
  const child=childResponse.json().run;
  assert.equal(child.locale,'en');
  await app.store.claimRun(child.id);await app.store.agentResult(task.id,child.agentTaskId,{runId:child.id,summary:'Checked'});await app.store.finishRun(child.id,'succeeded');
  let resume=(await app.store.listRuns(task.id)).find(run=>run.operation==='resume')!;
  assert.equal(resume.locale,'en');
  const steering=await app.inject({method:'POST',url:`/api/tasks/${task.id}/agent-tasks/${child.agentTaskId}/control`,payload:{action:'steer',message:'Check again'}});
  assert.equal(steering.statusCode,200,steering.body);
  assert.equal(steering.json().run.locale,'en');
  assert.equal((await app.store.getSnapshot(steering.json().run.id))!.run.locale,'en');
  await app.store.claimRun(steering.json().run.id);
  await app.store.controlAgentTask(task.id,child.agentTaskId,'steer','One more detail');
  await app.store.agentResult(task.id,child.agentTaskId,{runId:steering.json().run.id,summary:'Checked again',steeringRevision:1});
  await app.store.finishRun(steering.json().run.id,'succeeded');
  const followup=(await app.store.getRun((await app.store.workspace(task.id)).agentTasks[0].runId))!;
  assert.equal(followup.locale,'en');
  await app.store.claimRun(resume.id);
  await app.store.finishRun(resume.id,'interrupted',undefined,'startup_recovery');
  resume=(await app.store.listRuns(task.id)).find(run=>run.operation==='resume'&&run.status==='queued')!;
  assert.equal(resume.locale,'en');
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:(await app.store.getTask(task.id))!.revision,operations:[{type:'add_node',node:{id:'text',type:'text.template',definitionVersion:1,position:{x:0,y:0},data:{label:'Text',config:{template:'原文'}}}}]}});
  const execution=await post('runs',{requestId:'execute',parentRunId:parent.id,scope:'node',nodeId:'text',expectedRevision:(await app.store.getTask(task.id))!.revision});
  assert.equal(execution.statusCode,200,execution.body);
  assert.equal(execution.json().run.locale,'en');
});

test('worker sends captured language to Agent without altering user text',async t=>{
  let received:any;
  mockAgentHttp(t,async(url,options)=>{
    if(url.pathname==='/ready')return Response.json({status:'ok',acceptingChat:true,acceptingExecution:true,acceptingDelegation:true});
    received=JSON.parse(String(options.body));
    return Response.json({status:'succeeded'});
  });
  const {app,task,chat}=await fixture(t,true);
  const message='Keep the artwork words “新年快乐”.';
  await chat({requestId:'send',message,locale:'en-US'});
  assert.equal(await app.processNextRun(),true);
  assert.equal(received.run.locale,'en');assert.equal(received.run.message,message);
  assert.equal(received.task.messages[0].text,message);
  assert.equal((await app.store.listRuns(task.id)).length,1);
});

test('English error guidance uses safe codes and preserves status and request identity',async t=>{
  const {app,chat}=await fixture(t);
  const english=await chat({message:''},{'accept-language':'en-US,en;q=0.9','x-request-id':'english-error'});
  assert.equal(english.statusCode,400);assert.equal(english.json().error.code,'INVALID_MESSAGE');
  assert.match(english.json().error.message,/message/i);assert.doesNotMatch(english.json().error.message,/\p{Script=Han}/u);
  assert.equal(english.headers['x-request-id'],'english-error');
  const chinese=await chat({message:''},{'accept-language':'zh-CN'});
  assert.match(chinese.json().error.message,/请填写消息/);
  t.mock.method(app.store,'admitChat',async()=>{throw new ApiError(503,'UNKNOWN_PROVIDER_CODE','供应商原始响应 secret-provider-payload');});
  const unknown=await chat({message:'test'},{'accept-language':'en'});
  assert.equal(unknown.statusCode,503);assert.equal(unknown.json().error.code,'UNKNOWN_PROVIDER_CODE');
  assert.doesNotMatch(unknown.body,/secret-provider-payload|供应商/);
  assert.match(unknown.json().error.message,/status|unavailable|later/i);
});
