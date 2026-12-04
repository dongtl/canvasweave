import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createApp } from '../src/app.js';
import type { WorkflowNode } from '../src/contracts.js';
import {mockAgentHttp} from './helpers/agent-http.js';

const headers = {'x-internal-token':'test-token'};
const node = (id:string,type='llm'):WorkflowNode => ({id,type,definitionVersion:1,position:{x:0,y:0},data:{label:id}});
async function fixture(t:test.TestContext, options:Record<string,unknown>={}) {
  const dir=await mkdtemp(join(tmpdir(),'media-collab-'));
  const config={databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false,internalToken:'test-token',...options};
  const app=await createApp(config);
  t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'协作任务'}})).json();
  return {app,task,config};
}
async function edit(app:Awaited<ReturnType<typeof createApp>>,taskId:string,operations:unknown[]) {
  const task=await app.store.getTask(taskId);
  return app.inject({method:'PATCH',url:`/api/tasks/${taskId}/graph`,payload:{expectedRevision:task!.revision,operations}});
}

test('bind_input atomically creates a dependency, reuses ancestors, and rolls back invalid bindings',async t=>{
  const {app,task}=await fixture(t);
  const edited=await edit(app,task.id,[...['a','b','c'].map(id=>({type:'add_node',node:node(id)})),{type:'bind_input',id:'b',inputName:'text',value:{type:'ref',content:['a','text']}},{type:'bind_input',id:'c',inputName:'text',value:{type:'ref',content:['b','text']}}]);
  assert.equal(edited.statusCode,200,edited.body);
  assert.equal(edited.json().graph.edges.length,2);
  const rebound=await edit(app,task.id,[{type:'bind_input',id:'c',inputName:'text',value:{type:'ref',content:['a','text']}}]);
  assert.equal(rebound.statusCode,200,rebound.body);assert.equal(rebound.json().graph.edges.length,2);
  const revision=rebound.json().revision;
  for(const value of [{type:'ref',content:['c','text']},{type:'constant',content:{assetId:'foreign'}}]) {
    const invalid=await edit(app,task.id,[{type:'bind_input',id:'a',inputName:'text',value}]);
    assert.equal(invalid.statusCode,400,invalid.body);assert.equal((await app.store.getTask(task.id))!.revision,revision);
  }
  const constant=await edit(app,task.id,[{type:'bind_input',id:'c',inputName:'text',value:{type:'constant',content:'人工输入'}}]);
  assert.equal(constant.statusCode,200);assert.equal(constant.json().graph.nodes[2].data.inputsValues.text.content,'人工输入');
  assert.equal((await edit(app,task.id,[{type:'bind_input',id:'c',inputName:'text',value:{type:'template',content:'{{a.text}}'}}])).statusCode,200);
  assert.equal((await edit(app,task.id,[{type:'bind_input',id:'a',inputName:'text',value:{type:'template',content:'{{c.text}}'}}])).statusCode,400);
});

test('new condition dependencies require an explicit valid branch and operation contracts are published',async t=>{
  const {app,task}=await fixture(t);
  await edit(app,task.id,[{type:'add_node',node:node('branch','condition')},{type:'add_node',node:node('target')}]);
  const binding={type:'bind_input',id:'target',inputName:'value',value:{type:'ref',content:['branch','value']}};
  for(const extra of [{},{sourcePortID:'invented'}]) assert.equal((await edit(app,task.id,[{...binding,...extra}])).statusCode,400);
  const valid=await edit(app,task.id,[{...binding,sourcePortID:'true'}]);assert.equal(valid.statusCode,200,valid.body);
  assert.equal(valid.json().graph.edges[0].sourcePortID,'true');
  const contract=await app.inject({method:'GET',url:'/api/workflow-operations'});
  assert.equal(contract.statusCode,200);assert(contract.body.includes('bind_input'));assert(contract.body.includes('expectedRevision'));
  assert.equal((await app.inject({method:'GET',url:'/internal/workflow-operations'})).statusCode,401);
});

test('a collection saves five ordered selectors and adds each dependency once', async t => {
  const {app,task} = await fixture(t);
  const sources = ['rose', 'lily', 'iris', 'tulip', 'daisy'];
  const members = [...sources.map(id => ({type:'ref',content:[id,'images','0']})), {type:'ref',content:['iris','images']}];
  const value = {type:'collection',content:members};
  const result = await edit(app, task.id, [
    ...sources.map(id => ({type:'add_node', node:node(id,'image.generate')})),
    {type:'add_node',node:node('bouquet','image.generate')},
    {type:'bind_input',id:'bouquet',inputName:'references',value}
  ]);
  assert.equal(result.statusCode,200,result.body);
  const saved = await app.store.getTask(task.id);
  assert.deepEqual(saved?.graph.nodes.at(-1)?.data.inputsValues?.references,value);
  assert.deepEqual(saved?.graph.edges,sources.map(sourceNodeID => ({sourceNodeID,targetNodeID:'bouquet'})));
});

test('invalid collection edits leave the previous graph and revision intact', async t => {
  const {app,task} = await fixture(t);
  const original = await edit(app,task.id,[
    ...['source','target','downstream'].map(id => ({type:'add_node',node:node(id)})),
    {type:'set_edges',edges:[{sourceNodeID:'target',targetNodeID:'downstream'}]}
  ]);
  assert.equal(original.statusCode,200,original.body);
  const valid = {type:'ref',content:['source','data','literal.key with space']};
  const bind = (member:unknown) => edit(app,task.id,[{type:'bind_input',id:'target',inputName:'values',
    value:{type:'collection',content:[valid,member]}}]);
  for (const [member, code] of [
    [{type:'collection',content:[]},'INVALID_INPUT'],
    [{type:'template',content:'{{source.data}}'},'INVALID_INPUT'],
    [{type:'constant'},'INVALID_INPUT'],
    [{type:'ref',content:['source','images','0'],sourcePortID:'true'},'INVALID_INPUT'],
    [{type:'ref',content:['source','images.0']},'INVALID_INPUT'],
    [{type:'ref',content:['source','data','__proto__']},'INVALID_INPUT'],
    [{type:'ref',content:['missing','images']},'INVALID_INPUT'],
    [{type:'ref',content:['downstream','images']},'INVALID_GRAPH'],
    [{type:'constant',content:[{nested:{assetId:'foreign'}}]},'INVALID_ASSET']
  ] as const) {
    const rejected = await bind(member);
    assert.equal(rejected.statusCode,400,rejected.body);
    assert.equal(rejected.json().error.code,code,rejected.body);
    assert.deepEqual(await app.store.getTask(task.id),original.json());
  }
  const result = await bind({type:'constant',content:null});
  assert.equal(result.statusCode,200,result.body);
});

test('new condition collection sources require branch edges explicit in the same batch', async t => {
  const {app,task} = await fixture(t);
  const original = await edit(app,task.id,[
    {type:'add_node',node:node('left','condition')},
    {type:'add_node',node:node('right','condition')},
    {type:'add_node',node:node('plain')},
    {type:'add_node',node:node('target')}
  ]);
  assert.equal(original.statusCode,200,original.body);
  const binding = {type:'bind_input',id:'target',inputName:'values',value:{type:'collection',
    content:[{type:'ref',content:['left','value']},{type:'ref',content:['plain','text']},{type:'ref',content:['right','value']}]}};
  const edges = [{sourceNodeID:'left',targetNodeID:'target',sourcePortID:'true'},
    {sourceNodeID:'right',targetNodeID:'target',sourcePortID:'false'}];
  for (const operations of [[binding], [{...binding,sourcePortID:'true'}],
    [{type:'set_edges',edges:[{...edges[0],sourcePortID:undefined},edges[1]]},binding]]) {
    const invalid = await edit(app,task.id,operations);
    assert.equal(invalid.statusCode,400,invalid.body);
    assert.match(invalid.json().error.message,/condition|branch|sourcePortID/i);
    assert.deepEqual(await app.store.getTask(task.id),original.json());
  }
  const saved = await edit(app,task.id,[binding,{type:'set_edges',edges}]);
  assert.equal(saved.statusCode,200,saved.body);
  assert.deepEqual(saved.json().graph.edges,[...edges,{sourceNodeID:'plain',targetNodeID:'target'}]);
});

test('a collection reuses an explicitly branched ancestor through a newly bound ordinary source', async t => {
  const {app,task} = await fixture(t);
  const branch = {sourceNodeID:'branch',targetNodeID:'plain',sourcePortID:'false'};
  const saved = await edit(app,task.id,[
    {type:'add_node',node:node('branch','condition')},
    {type:'add_node',node:node('plain')},
    {type:'add_node',node:node('target')},
    {type:'set_edges',edges:[branch]},
    {type:'bind_input',id:'target',inputName:'values',value:{type:'collection',content:[
      {type:'ref',content:['branch','value']},{type:'ref',content:['plain','text']}
    ]}}
  ]);
  assert.equal(saved.statusCode,200,saved.body);
  assert.deepEqual(saved.json().graph.edges,[branch,{sourceNodeID:'plain',targetNodeID:'target'}]);
});

test('malformed replacement edges return INVALID_GRAPH without saving the batch', async t => {
  const {app,task} = await fixture(t);
  const before = await edit(app,task.id,[
    {type:'add_node',node:node('source')},
    {type:'add_node',node:node('target')}
  ]);
  assert.equal(before.statusCode,200,before.body);
  const replace = {type:'set_edges',edges:[null]};
  const bind = {type:'bind_input',id:'target',inputName:'values',value:{type:'collection',
    content:[{type:'ref',content:['source','text']}]}};
  for (const operations of [[replace],[replace,bind],[bind,replace]]) {
    const result = await edit(app,task.id,operations);
    assert.equal(result.statusCode,400,result.body);
    assert.equal(result.json().error.code,'INVALID_GRAPH');
    assert.deepEqual(await app.store.getTask(task.id),before.json());
  }
});

test('conversation events are authenticated, ordered, deduplicated and durable with run-linked messages',async t=>{
  const {app,task,config}=await fixture(t);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'你好'}})).json().run;
  const url=`/internal/tasks/${task.id}/runs/${run.id}/events`;
  const payload={id:'event-a',type:'text.delta',text:'正在处理'};
  assert.equal((await app.inject({method:'POST',url,payload})).statusCode,401);
  const saved=await app.inject({method:'POST',url,headers,payload});assert.equal(saved.statusCode,200,saved.body);
  assert.equal(saved.json().sequence,1);
  assert.deepEqual((await app.inject({method:'POST',url,headers,payload})).json(),saved.json());
  assert.equal((await app.inject({method:'POST',url,headers,payload:{...payload,text:'changed'}})).statusCode,409);
  assert.equal((await app.inject({method:'POST',url,headers,payload:{id:'event-b',type:'reasoning',text:'private'}})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url,headers,payload:{id:'event-c',type:'status',text:{invalid:true}}})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url,headers,payload:{id:'unknown-node',type:'canvas.focus',nodeIds:['missing']}})).statusCode,400);
  const other=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'其他任务'}})).json();
  assert.equal((await app.inject({method:'POST',url:`/internal/tasks/${other.id}/runs/${run.id}/events`,headers,payload:{id:'event-d',type:'status',text:'x'}})).statusCode,404);
  const done=await app.inject({method:'POST',url:`/internal/tasks/${task.id}/actions`,headers,payload:{expectedRevision:1,message:{text:'完成',runId:run.id}}});
  assert.equal(done.statusCode,200,done.body);assert.equal(done.json().messages.at(-1).runId,run.id);
  await app.close();const reopened=await createApp(config);
  try {
    const history=await reopened.inject({method:'GET',url:`/api/tasks/${task.id}/conversation-events`});
    assert.equal(history.statusCode,200,history.body);assert.deepEqual(history.json().events,[saved.json()]);
    assert.deepEqual((await reopened.inject({method:'GET',url:`/api/tasks/${task.id}/conversation-events?afterSequence=1`})).json().events,[]);
  } finally {await reopened.close();}
});

test('late node results report semantic title changes and derived stale cannot alter idempotency',async t=>{
  const {app,task}=await fixture(t);
  await edit(app,task.id,[{type:'add_node',node:{...node('a'),data:{label:'a',title:'原始文案'}}}]);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'all'}})).json();
  await edit(app,task.id,[{type:'update_node',id:'a',data:{title:'人工新文案'}}]);
  const url=`/internal/tasks/${task.id}/runs/${run.id}/node-runs`;
  const payload={id:'late-result',runId:run.id,taskId:task.id,nodeId:'a',nodeType:'llm',definitionVersion:1,status:'succeeded',inputs:{},outputs:{text:'old result'},startedAt:'2026-09-17T00:00:00Z',stale:false};
  const saved=await app.inject({method:'POST',url,headers,payload});assert.equal(saved.statusCode,200,saved.body);assert.equal(saved.json().stale,true);
  const retry=await app.inject({method:'POST',url,headers,payload:saved.json()});assert.equal(retry.statusCode,200,retry.body);
});

test('uncertain execution responses remain unknown and are never automatically resubmitted',async t=>{
  const {app,task}=await fixture(t,{agentUrl:'https://agent.invalid'});
  let executions=0;
  mockAgentHttp(t,async(url:URL)=>{
    if(url.pathname==='/ready')return Response.json({acceptingChat:true,acceptingExecution:true});
    executions++;
    return executions===1?new Response('not json',{status:200}):new Response('server failed',{status:500});
  });
  for(const operation of ['execute','chat']) {
    const response=operation==='chat'
      ?await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'请继续'}})
      :await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation}});
    const run=operation==='chat'?response.json().run:response.json();
    assert.equal(await app.processNextRun(),true);assert.equal((await app.store.getRun(run.id))!.status,'unknown');
    assert.equal(await app.processNextRun(),false);
  }
  assert.equal(executions,2);
});

test('Agent HTTP errors retain only redacted public details without changing uncertainty semantics',async t=>{
  const {app}=await fixture(t,{agentUrl:'https://agent.invalid'});
  const cases=[
    {status:400,payload:{detail:'图片尺寸不支持 api_key=PRIVATE_VALUE',stack:'PRIVATE_STACK',input:'PRIVATE_INPUT'},state:'failed',expected:'图片尺寸不支持'},
    {status:422,payload:{error:{message:'节点 image-1 缺少 prompt'},input:'PRIVATE_INPUT'},state:'failed',expected:'节点 image-1 缺少 prompt'},
    {status:403,payload:{message:'当前服务未授权该模型'},state:'failed',expected:'当前服务未授权该模型'},
    {status:500,payload:{detail:'存储服务暂不可用'},state:'unknown',expected:'存储服务暂不可用'},
    {status:429,payload:{detail:'PRIVATE_BUSY_DETAIL'},state:'failed',expected:'Agent 正在处理其他任务'},
    {status:400,raw:'{ invalid json',state:'unknown',expected:'verify before retrying'},
    {status:400,raw:'<html>PRIVATE_HTML</html>',contentType:'text/html',state:'failed',expected:'HTTP 400'},
  ];
  let current=cases[0];let executeCount=0;
  mockAgentHttp(t,async(url:URL)=>{
    if(url.pathname==='/ready')return Response.json({acceptingChat:true,acceptingExecution:true});
    executeCount++;
    return current.raw!==undefined?new Response(current.raw,{status:current.status,headers:{'content-type':current.contentType??'application/json'}}):Response.json(current.payload,{status:current.status});
  });
  for(const item of cases) {
    current=item;
    const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'独立测试响应'}})).json();
    const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
    assert.equal(await app.processNextRun(),true);
    const saved=(await app.store.getRun(run.id))!;
    assert.equal(saved.status,item.state);assert(saved.error?.includes(item.expected),saved.error);
    assert(!saved.error?.includes('PRIVATE_'));assert(saved.error!.length<=500);
    assert.equal(await app.processNextRun(),false);
  }
  assert.equal(executeCount,cases.length);
});

test('internal run admission is revision guarded, persistent and payload-idempotent',async t=>{
  const {app,task,config}=await fixture(t);
  await edit(app,task.id,[{type:'add_node',node:node('a')}]);
  const parent=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'运行'}})).json().run;
  const url=`/internal/tasks/${task.id}/runs`;
  const payload={scope:'node',nodeId:'a',requestId:'request-a',parentRunId:parent.id,expectedRevision:2};
  const first=await app.inject({method:'POST',url,headers,payload});assert.equal(first.statusCode,200,first.body);
  const run=first.json().run;assert.equal(run.parentRunId,parent.id);assert.equal(run.inputRevision,2);
  await edit(app,task.id,[{type:'update_node',id:'a',data:{prompt:'new'}}]);
  assert.equal((await app.inject({method:'POST',url,headers,payload})).json().run.id,run.id);
  assert.equal((await app.inject({method:'POST',url,headers,payload:{...payload,scope:'all'}})).statusCode,409);
  assert.equal((await app.inject({method:'POST',url,headers,payload:{...payload,requestId:'stale'}})).statusCode,409);
  assert.equal((await app.store.getSnapshot(run.id))!.task.graph.nodes[0].data.prompt,undefined);
  await app.close();const reopened=await createApp(config);
  try {assert.equal((await reopened.inject({method:'POST',url,headers,payload})).json().run.id,run.id);assert.equal((await reopened.store.listRuns(task.id)).filter(r=>r.operation==='execute').length,1);}finally{await reopened.close();}
});

test('chat and execution workers advance independently and use separate readiness gates',async t=>{
  const {app,task}=await fixture(t,{agentUrl:'https://agent.invalid'});
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});t.after(()=>release());
  let entered!:()=>void;const running=new Promise<void>(r=>{entered=r;});
  let executing=false;
  mockAgentHttp(t,async(url:URL,options:RequestInit)=>{
    if(url.pathname==='/ready') return Response.json({status:'ok',acceptingChat:true,acceptingExecution:!executing});
    const request=JSON.parse(String(options.body));
    if(request.run.operation==='chat') return Response.json({status:'succeeded'});
    executing=true;entered();await gate;return Response.json({status:'succeeded'});
  });
  const execution=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'all'}})).json();
  const first=app.processNextRun();await running;
  const chat=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'还在执行吗'}})).json().run;
  try {assert.equal(await app.processNextRun(),true);assert.equal((await app.store.getRun(chat.id))!.status,'succeeded');assert.equal((await app.store.getRun(execution.id))!.status,'running');}finally{release();await first;}
});

test('cancel preserves queued and running states until Agent acknowledges safe interruption',async t=>{
  const {app,task}=await fixture(t,{agentUrl:'https://agent.invalid'});
  const queued=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  const cancelled=await app.inject({method:'POST',url:`/api/runs/${queued.id}/cancel`});assert.equal(cancelled.statusCode,200,cancelled.body);assert.equal(cancelled.json().run.status,'interrupted');
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  let release!:(value:Response)=>void;const gate=new Promise<Response>(r=>{release=r;});
  let entered!:()=>void;const running=new Promise<void>(r=>{entered=r;});
  mockAgentHttp(t,async(url:URL,options:RequestInit)=>{
    if(url.pathname==='/ready') return Response.json({status:'ok',acceptingChat:true,acceptingExecution:true});
    if(url.pathname===`/v1/runs/${run.id}/cancel`) {
      assert.equal(new Headers(options.headers).get('x-internal-token'),'test-token');
      return Response.json({accepted:true});
    }
    entered();return gate;
  });
  const active=app.processNextRun();await running;
  try {
    const stopping=await app.inject({method:'POST',url:`/api/runs/${run.id}/cancel`});
    assert.equal(stopping.statusCode,200,stopping.body);assert.equal(stopping.json().run.status,'running');assert(stopping.json().run.cancelRequestedAt);
  }finally{release(Response.json({status:'interrupted',message:'已停止'}));await active;}
  assert.equal((await app.store.getRun(run.id))!.status,'interrupted');assert.equal(await app.processNextRun(),false);
});

test('stale results follow execution ancestors but ignore layout labels messages and unrelated nodes',async t=>{
  const {app,task}=await fixture(t);
  await edit(app,task.id,[...['source','target','unrelated'].map(id=>({type:'add_node',node:node(id)})),{type:'set_edges',edges:[{sourceNodeID:'source',targetNodeID:'target'}]}]);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',nodeId:'target',scope:'node'}})).json();
  await app.store.upsertNodeRun({id:'result',runId:run.id,taskId:task.id,nodeId:'target',nodeType:'llm',definitionVersion:1,status:'succeeded',inputs:{},outputs:{text:'done'},startedAt:'2026-09-17T00:00:00Z'});
  const stale=async()=>((await app.inject({method:'GET',url:`/api/tasks/${task.id}`})).json().nodeRuns[0].stale);
  assert.equal(await stale(),false);
  await edit(app,task.id,[{type:'update_node',id:'source',position:{x:100,y:200},data:{label:'重命名'}},{type:'update_node',id:'unrelated',data:{prompt:'unrelated'}}]);
  await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'你好'}});
  assert.equal(await stale(),false);
  await edit(app,task.id,[{type:'update_node',id:'source',data:{prompt:'changed'}}]);
  assert.equal(await stale(),true);
});

test('event text is complete while explicit secrets are redacted',async t=>{
  const {app,task}=await fixture(t);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'你好'}})).json().run;
  const text='正'.repeat(5000)+' api_key=DO_NOT_STORE';
  const event=await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${run.id}/events`,headers,payload:{id:'long-text',type:'text.delta',text}});
  assert.equal(event.statusCode,200,event.body);assert(event.json().text.startsWith('正'.repeat(5000)));assert(!event.body.includes('DO_NOT_STORE'));
});

test('SSE replays only persisted conversation events after its durable cursor without a server',async t=>{
  const {app,task}=await fixture(t);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'你好'}})).json().run;
  for(const id of ['first','second'])await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${run.id}/events`,headers,payload:{id,type:'status',text:id}});
  let replayRead!:()=>void;const ready=new Promise<void>(resolve=>{replayRead=resolve;});
  const original=app.store.listConversationEvents.bind(app.store);
  t.mock.method(app.store,'listConversationEvents',async(...args:Parameters<typeof original>)=>{const result=await original(...args);replayRead();return result;});
  const streamed=app.inject({method:'GET',url:`/api/tasks/${task.id}/events`,headers:{'last-event-id':'conversation:1'}});
  await ready;
  await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${run.id}/events`,headers,payload:{id:'live',type:'status',text:'live'}});
  await app.stopWorker();
  const response=await streamed;
  assert.equal(response.statusCode,200);assert.match(response.body,/id: conversation:2/);assert.match(response.body,/id: conversation:3/);
  const events=response.body.split('\n\n').filter(frame=>frame.includes('event: conversation.event')).map(frame=>JSON.parse(frame.split('\n').find(line=>line.startsWith('data: '))!.slice(6)));
  assert.deepEqual(events.map(event=>event.id),['second','live']);
});

for(const initialStatus of [404,200])test(`a cancel before Agent admission with HTTP ${initialStatus} is retried as control only`,async t=>{
  const {app,task}=await fixture(t,{agentUrl:'https://agent.invalid'});
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute'}})).json();
  let release!:(response:Response)=>void;const gate=new Promise<Response>(r=>{release=r;});
  let entered!:()=>void;const started=new Promise<void>(r=>{entered=r;});
  let cancelCount=0,executionCount=0;
  mockAgentHttp(t,async(url:URL)=>{
    if(url.pathname==='/ready')return Response.json({acceptingChat:true,acceptingExecution:true});
    if(url.pathname.endsWith('/cancel')) {
      cancelCount++;
      // Cover the route request and the monitor's first attempt before admission.
      if(cancelCount<=2)return Response.json({accepted:false},{status:initialStatus});
      release(Response.json({status:'interrupted'}));return Response.json({accepted:true});
    }
    executionCount++;entered();return gate;
  });
  const execution=app.processNextRun();await started;
  try {
    const response=await app.inject({method:'POST',url:`/api/runs/${run.id}/cancel`});assert.equal(response.json().run.status,'running');
    const settled=await Promise.race([execution.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),1200))]);
    assert.equal(settled,true,'persisted cancel must be delivered after the initial admission race');
    assert.equal((await app.store.getRun(run.id))!.status,'interrupted');assert.equal(executionCount,1);
  }finally{release(Response.json({status:'interrupted'}));await execution;}
});
