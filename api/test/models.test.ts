import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createConfiguredApp} from '../src/app.js';
import {ModelService,requiredModelPurposes} from '../src/models.js';
import type {ExecuteRequest,Run,Workflow} from '../src/contracts.js';
import {canvasFixture,slot} from './helpers/canvas.js';
import {Store} from '../src/store.js';

function legacyInput(strategy:string):ExecuteRequest {
  const time='2026-12-05T00:00:00Z';
  const graph:Workflow={nodes:[
    {id:'source',type:'source',position:{x:0,y:0},data:{label:'Source',extractionStatus:'complete'}},
    {id:'plan',type:'plan',position:{x:0,y:0},data:{label:'Plan',facts:[{id:'fact',text:'Existing verified fact'}]}},
    {id:'image',type:'image',position:{x:0,y:0},data:{label:'Image',strategy}},
    {id:'export',type:'export',position:{x:0,y:0},data:{label:'Export'}}],edges:[
      {sourceNodeID:'source',targetNodeID:'plan'},{sourceNodeID:'plan',targetNodeID:'image'},
      {sourceNodeID:'image',targetNodeID:'export'}]};
  const run:Run={id:'legacy',taskId:'task',operation:'generate',nodeId:'image',status:'queued',inputRevision:0,createdAt:time,updatedAt:time};
  return {run,task:{id:'task',title:'Legacy',requirement:'Keep the requested operation',graph,messages:[],revision:0,createdAt:time,updatedAt:time},assets:[]};
}

test('prepared legacy image operations require their actual model purpose, while preservation stays local',()=>{
  for(const [strategy,expected] of [['preserve',[]],['edit',['imageEdit']],['generate',['imageGenerate']]] as const){
    const input=legacyInput(strategy);assert.deepEqual(requiredModelPurposes(input.run,input),expected,strategy);
  }
});

test('legacy purpose capture follows actual descendant and ancestor execution, not unrelated nodes or v2 node scope',()=>{
  const input=legacyInput('preserve');input.run.scope='node';
  input.task.graph.nodes.push({id:'sibling',type:'image',position:{x:0,y:0},data:{label:'Sibling',strategy:'edit'}},
    {id:'unrelated',type:'image',position:{x:0,y:0},data:{label:'Unrelated',strategy:'generate'}});
  input.task.graph.edges.push({sourceNodeID:'sibling',targetNodeID:'export'});
  assert.deepEqual(requiredModelPurposes(input.run,input),['imageEdit']);
});

test('legacy replanning still captures its main model, including historical extraction that creates a plan',()=>{
  const generate=legacyInput('edit');generate.task.graph.nodes.find(n=>n.id==='plan')!.data.needsRebind=true;
  assert(requiredModelPurposes(generate.run,generate).includes('main'));
  const extract=legacyInput('preserve');extract.run.operation='extract';
  assert.deepEqual(requiredModelPurposes(extract.run,extract),[]);
  extract.task.graph.nodes.find(n=>n.id==='plan')!.data.needsRebind=true;
  assert(requiredModelPurposes(extract.run,extract).includes('main'));
});

async function fixture(t:test.TestContext){
  const profiles=['main-a','main-b','image-a'].map((id,index)=>({id,label:id,connectionId:'local-provider',
    connectionRevision:'1'.repeat(64),provider:'openai',mode:'direct',baseUrl:'https://provider.example/v1',gateway:{},
    model:id,apiFlavor:id.startsWith('image')?'openai_images':'chat_completions',revision:String(index+2).repeat(64),
    capabilities:id.startsWith('image')?{generate:'supported',edit:'supported',references:'supported',maxReferenceImages:3,supportedSizes:['1024x1024']}:
      {tools:'supported',vision:'supported'},capabilitySource:'administrator',available:true}));
  const catalog={schemaVersion:1,revision:'a'.repeat(64),profiles,defaults:{main:'main-a',vision:'follow_main',imageGenerate:'image-a',imageEdit:'follow_image_generate'},legacy:false,managerUrl:null};
  const state={catalog,resolveCalls:0,checkCalls:0,registrationCalls:0,guidanceCalls:0,unsafeGuidance:false,unavailable:false,leak:false,unsafeCheck:false,
    unsafeRegistration:undefined as 'credential'|'capabilities'|undefined,registrationConflict:false};
  const agent=createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.headers['x-internal-token']!=='fixture-internal'){res.writeHead(401);res.end('{}');return;}
    if(state.unavailable){res.writeHead(503);res.end('{}');return;}
    if(req.url==='/v1/models'){res.end(JSON.stringify(state.catalog));return;}
    if(req.url==='/v1/node-definitions'){res.end(JSON.stringify({definitions:['image.generate','image.edit'].map(type=>({type,version:1,label:type,category:'image',description:'Create image',inputSchema:{properties:{references:{type:'array'}}},outputSchema:{},defaults:{config:{size:'2K'}},capabilities:state.catalog.legacy?{imageConstraints:{allowCustomSize:true,verified:true,supportedSizes:['1K','2K'],maxReferenceImages:10}}:{}}))}));return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    const input=JSON.parse(raw||'{}');
    if(req.url==='/v1/models/connections/guidance'){state.guidanceCalls++;res.end(JSON.stringify(state.unsafeGuidance?{maxReferenceImages:14,apiKey:'unsafe'}:{maxReferenceImages:14}));return;}
    if(req.url==='/v1/models/check'){state.checkCalls++;res.end(JSON.stringify({status:'succeeded',calls:input.live?(input.capability==='tools'?2:1):0,evidence:'protocol_response',...(state.unsafeCheck?{receipt:{apiKey:'should-never-enter-check-history'}}:{})}));return;}
    if(req.url==='/v1/models/connections'){
      state.registrationCalls++;
      if(state.registrationConflict){res.writeHead(409);res.end(JSON.stringify({code:'MODEL_CONNECTION_CONFLICT',message:input.apiKey}));return;}
      if(input.label==='Model contains pK7'){
        res.writeHead(400);res.end(JSON.stringify({code:'MODEL_CONNECTION_INVALID',message:'Previously registered credential pK7'}));return;
      }
      if(input.apiKey!=='synthetic-connection-at-api'||input.chatModel!=='team-chat'||'unexpected' in input){
        res.writeHead(400);res.end(JSON.stringify({code:'MODEL_CONNECTION_INVALID',message:input.apiKey}));return;
      }
      const added={...profiles[0],id:'new-main',label:input.label,model:input.chatModel,baseUrl:input.baseUrl,gateway:input.gateway??{},
        capabilities:input.vision&&input.maxInputImages?{tools:'supported',vision:'supported',maxInputImages:input.maxInputImages}:profiles[0].capabilities};
      const next={...state.catalog,revision:'b'.repeat(64),profiles:[...state.catalog.profiles,added]};
      if(!state.unsafeRegistration)state.catalog=next;
      const returned=state.unsafeRegistration==='credential'?{...added,label:`echoed ${input.apiKey}`}:
        state.unsafeRegistration==='capabilities'?{...added,capabilities:{tools:{apiKey:'different-synthetic-key'}}}:added;
      res.end(JSON.stringify({catalog:{...next,profiles:[...next.profiles.slice(0,-1),returned]},profiles:{main:added.id}}));return;
    }
    if(req.url!=='/v1/models/resolve'){res.writeHead(404);res.end('{}');return;}
    state.resolveCalls++;
    if(input.expectedRevision&&input.expectedRevision!==catalog.revision){res.writeHead(409);res.end(JSON.stringify({code:'MODEL_CATALOG_CHANGED'}));return;}
    const bindings={...catalog.defaults,...input.bindings};
    const ids={...bindings};if(ids.vision==='follow_main')ids.vision=ids.main;if(ids.imageEdit==='follow_image_generate')ids.imageEdit=ids.imageGenerate;
    if(Object.values(ids).some(id=>id!==null&&!profiles.some(p=>p.id===id))){res.writeHead(400);res.end(JSON.stringify({code:'MODEL_SELECTION_INVALID'}));return;}
    if(input.required?.some((purpose:string)=>!ids[purpose as keyof typeof ids])){res.writeHead(400);res.end(JSON.stringify({code:'MODEL_UNAVAILABLE'}));return;}
    const snapshot:any={schemaVersion:1,catalogRevision:catalog.revision,bindings,
      profiles:Object.fromEntries(Object.entries(ids).map(([purpose,id])=>{const found=profiles.find(p=>p.id===id);if(!found)return[purpose,null];const {available,...profile}=found;return[purpose,profile];})),
      bindingVersion:input.bindingVersion??0,localOnly:false};
    snapshot.id=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
    if(state.leak)snapshot.apiKey='should-never-enter-public-api';
    res.end(JSON.stringify(snapshot));
  });
  await new Promise<void>(resolve=>agent.listen(0,'127.0.0.1',resolve));
  const address=agent.address();assert(address&&typeof address!=='string');
  const dir=await mkdtemp(join(tmpdir(),'canvasweave-models-'));
  const app=await createConfiguredApp({databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false,
    agentUrl:`http://127.0.0.1:${address.port}`,internalToken:'fixture-internal'});
  t.after(async()=>{await app.close();await new Promise<void>(resolve=>agent.close(()=>resolve()));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Test model routing'}})).json();
  return {app,task,state,models:new ModelService(`http://127.0.0.1:${address.port}`,'fixture-internal')};
}

test('model connection guidance returns only local limits without credentials, binding changes or provider calls',async t=>{
 const {app,state}=await fixture(t),input={provider:'volcengine',mode:'direct',imageModel:'doubao-seedream-4-5-251128'};
 const response=await app.inject({method:'POST',url:'/api/model-connections/guidance',payload:input});assert.equal(response.statusCode,200);assert.deepEqual(response.json(),{maxReferenceImages:14});assert.equal(state.checkCalls,0);assert.equal(state.registrationCalls,0);
 assert.equal((await app.inject({method:'POST',url:'/api/model-connections/guidance',payload:{...input,apiKey:'must-not-forward'}})).statusCode,400);assert.equal(state.guidanceCalls,1);
 state.unsafeGuidance=true;const unsafe=await app.inject({method:'POST',url:'/api/model-connections/guidance',payload:input});assert.equal(unsafe.statusCode,503);assert(!unsafe.body.includes('unsafe'));
});

const registration={requestId:'connection-request',label:'Team model',provider:'openai',mode:'direct',
  baseUrl:'https://provider.example/v1',apiKey:'synthetic-connection-at-api',chatModel:'team-chat'};

test('model connection creation returns the registered profiles without changing settings or probing the model',async t=>{
  const {app,state}=await fixture(t);
  const initial=(await app.inject('/api/model-settings')).json();
  const response=await app.inject({method:'POST',url:'/api/model-connections',headers:{host:'workbench.invalid',origin:'http://workbench.invalid'},payload:registration});
  assert.equal(response.statusCode,200);
  assert.deepEqual(response.json().profiles,{main:'new-main'});
  assert.equal(response.json().catalog.profiles.find((p:any)=>p.id==='new-main').model,'team-chat');
  assert.ok(!response.body.includes(registration.apiKey));
  const after=(await app.inject('/api/model-settings')).json();
  assert.deepEqual(after.bindings,initial.bindings);assert.equal(after.version,initial.version);
  assert.equal(state.registrationCalls,1);assert.equal(state.resolveCalls,0);assert.equal(state.checkCalls,0);
});

test('model connection creation rejects other origins, unknown fields and invalid credential placement before forwarding',async t=>{
  const {app,state}=await fixture(t);
  const send=(payload:unknown,origin='http://workbench.invalid')=>
    app.inject({method:'POST',url:'/api/model-connections',headers:{host:'workbench.invalid',origin},payload:payload as object});
  assert.equal((await send(registration,'https://other.invalid')).statusCode,403);
  assert.equal((await send(registration,'http://workbench.invalid:8080')).statusCode,403);
  for(const payload of [{...registration,unexpected:registration.apiKey}, {...registration,baseUrl:'https://user:password@provider.example/v1'},
    {...registration,baseUrl:'https://provider.example/v1?'}, {...registration,label:`Credential ${registration.apiKey}`},
    {...registration,label:'An embedded pk7 value',apiKey:'pk7'}, {...registration,vision:'yes'}, {...registration,chatModel:['team-chat']}]){
    const response=await send(payload);
    assert.equal(response.statusCode,400);assert.ok(!response.body.includes(registration.apiKey));
  }
  assert.equal(state.registrationCalls,0);
});

test('model connection creation drops credential-bearing upstream responses and conflict details',async t=>{
  const {app,state}=await fixture(t);
  const send=()=>app.inject({method:'POST',url:'/api/model-connections',payload:registration});
  state.unsafeRegistration='credential';
  const invalid=await send();assert.equal(invalid.statusCode,503);assert.ok(!invalid.body.includes(registration.apiKey));
  state.unsafeRegistration='capabilities';
  const malformed=await send();assert.equal(malformed.statusCode,503);assert.ok(!malformed.body.includes('different-synthetic-key'));
  state.registrationConflict=true;
  const conflict=await send();assert.equal(conflict.statusCode,409);assert.equal(conflict.json().error.code,'MODEL_CONNECTION_CONFLICT');
  assert.ok(!conflict.body.includes(registration.apiKey));
});

test('model connection creation forwards a valid visual input limit and requires it when vision is declared',async t=>{
  const {app,state}=await fixture(t);
  const send=(fields:object)=>app.inject({method:'POST',url:'/api/model-connections',payload:{...registration,...fields}});
  const response=await send({vision:true,maxInputImages:2});
  assert.equal(response.statusCode,200);
  assert.equal(response.json().catalog.profiles.find((p:any)=>p.id==='new-main').capabilities.maxInputImages,2);
  for(const fields of [{vision:true},{vision:true,maxInputImages:0},{vision:true,maxInputImages:21},
    {vision:true,maxInputImages:1.5},{vision:true,maxInputImages:true},{vision:false,maxInputImages:2},{maxInputImages:2}]){
    assert.equal((await send(fields)).statusCode,400);
  }
  assert.equal(state.registrationCalls,1);
});

test('model connection creation omits the Agent detail if a previously registered short key is detected',async t=>{
  const {app}=await fixture(t);
  const result=await app.inject({method:'POST',url:'/api/model-connections',payload:{...registration,label:'Model contains pK7'}});
  assert.equal(result.statusCode,400);
  assert.equal(result.json().error.code,'MODEL_CONNECTION_INVALID');
  assert.ok(!result.body.includes('pK7'));
});

test('model connection creation accepts the Agent Unicode boundaries and declines unreadable endpoints',async t=>{
  const {app,state}=await fixture(t);
  const send=(fields:object)=>app.inject({method:'POST',url:'/api/model-connections',payload:{...registration,...fields}});
  for(const baseUrl of ['https://300.0.0.1/v1','http://[fe80::1%25eth0]:8080/v1','https://provider.123/v1',
    'https://[::1]extra/v1','https://xn--invalid-/v1'])assert.equal((await send({baseUrl})).statusCode,400);
  assert.equal(state.registrationCalls,0);
  const label='🧩'.repeat(200),type='🔌'.repeat(100),baseUrl='http://[::1]:8080/openai';
  const result=await send({label,baseUrl,mode:'gateway',gateway:{type}});
  assert.equal(result.statusCode,200);
  const profile=result.json().catalog.profiles.find((p:any)=>p.id==='new-main');
  assert.equal(profile.label,label);assert.equal(profile.gateway.type,type);assert.equal(profile.baseUrl,baseUrl);
  assert.equal((await app.inject('/api/model-settings')).statusCode,200);
});

test('model connection catalog keeps saved shorthand and internationalized endpoint text readable',async t=>{
  const {app,state}=await fixture(t);
  const shorthand='http://127.1:8080/v1';
  for(const baseUrl of [shorthand,'https://api.xn--158h.ws/v1','https://api.🚀.ws/v1']){
    state.catalog.profiles[0].baseUrl=baseUrl;
    const settings=await app.inject('/api/model-settings');
    assert.equal(settings.statusCode,200);
    assert.equal(settings.json().catalog.profiles[0].baseUrl,baseUrl);
  }
  const registered=await app.inject({method:'POST',url:'/api/model-connections',payload:{...registration,baseUrl:shorthand}});
  assert.equal(registered.statusCode,400);
  assert.equal(state.registrationCalls,0);
});

test('production app exposes credential-free model settings and saves choices with version CAS',async t=>{
  const {app,state}=await fixture(t);
  const initial=await app.inject('/api/model-settings');assert.equal(initial.statusCode,200);
  assert.equal(initial.json().version,0);assert.equal(initial.json().bindings.main,'main-a');
  const payload={expectedVersion:0,catalogRevision:state.catalog.revision,bindings:{...state.catalog.defaults,main:'main-b'}};
  const saved=await app.inject({method:'PATCH',url:'/api/model-settings',payload});assert.equal(saved.statusCode,200);
  assert.equal(saved.json().version,1);
  const conflict=await app.inject({method:'PATCH',url:'/api/model-settings',payload});assert.equal(conflict.statusCode,409);
  assert.equal(conflict.json().error.code,'MODEL_SETTINGS_CONFLICT');
  assert.equal((await app.inject('/api/model-settings')).json().bindings.main,'main-b');
  assert.ok(!initial.body.includes('credentialEnv'));assert.ok(!initial.body.includes('fixture-internal'));
});

test('chat admission captures model once and exact retry after defaults change or outage returns original run',async t=>{
  const {app,task,state}=await fixture(t);
  const request={method:'POST' as const,url:`/api/tasks/${task.id}/chat`,payload:{requestId:'same-request',message:'Create an image'}};
  const first=await app.inject(request);assert.equal(first.statusCode,200);
  const original=first.json().run;assert.equal(original.modelSnapshot.profiles.main.id,'main-a');
  await app.inject({method:'PATCH',url:'/api/model-settings',payload:{expectedVersion:0,catalogRevision:state.catalog.revision,bindings:{...state.catalog.defaults,main:'main-b'}}});
  state.unavailable=true;
  const retried=await app.inject(request);assert.equal(retried.statusCode,200);
  assert.equal(retried.json().run.id,original.id);assert.deepEqual(retried.json().run.modelSnapshot,original.modelSnapshot);
  const snapshot=await app.store.getSnapshot(original.id);assert.deepEqual(snapshot?.run.modelSnapshot,original.modelSnapshot);
});

test('new roots take new defaults while concurrent duplicate chat requests admit only once',async t=>{
  const {app,task,state}=await fixture(t);
  const request={method:'POST' as const,url:`/api/tasks/${task.id}/chat`,payload:{requestId:'concurrent',message:'Plan it'}};
  const [a,b]=await Promise.all([app.inject(request),app.inject(request)]);
  assert.equal(a.statusCode,200);assert.equal(a.json().run.id,b.json().run.id);assert.equal(state.resolveCalls,1);
  await app.inject({method:'PATCH',url:'/api/model-settings',payload:{expectedVersion:0,catalogRevision:state.catalog.revision,bindings:{...state.catalog.defaults,main:'main-b'}}});
  const next=await app.inject({...request,payload:{requestId:'new-request',message:'Continue with the new model'}});
  assert.equal(next.statusCode,200);assert.equal(next.json().run.modelSnapshot.profiles.main.id,'main-b');
});

test('automatic internal child inherits parent snapshot even after global selection changes',async t=>{
  const {app,task,state}=await fixture(t);
  const graph=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:task.revision,
    operations:[{type:'add_node',node:{id:'text',type:'text.template',definitionVersion:1,position:{x:0,y:0},data:{label:'Text',config:{template:'Local'}}}}]}});
  assert.equal(graph.statusCode,200);
  const root=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{requestId:'root',message:'Plan'}})).json().run;
  assert.equal(await app.store.claimRun(root.id),true);
  await app.inject({method:'PATCH',url:'/api/model-settings',payload:{expectedVersion:0,catalogRevision:state.catalog.revision,bindings:{...state.catalog.defaults,main:'main-b'}}});
  const current=(await app.store.getTask(task.id))!;
  const child=await app.store.createInternalRun({id:randomUUID(),taskId:task.id,parentRunId:root.id,operation:'execute',scope:'node',nodeId:'text',status:'queued',inputRevision:current.revision,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()},'child',current.revision);
  assert.deepEqual(child.modelSnapshot,root.modelSnapshot);
});

test('unavailable Agent prevents new model jobs without leaving queued runs and permits local canvas work',async t=>{
  const {app,task,state}=await fixture(t);state.unavailable=true;
  const chat=await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{requestId:'no-agent',message:'Plan'}});
  assert.equal(chat.statusCode,503);assert.equal((await app.store.listRuns(task.id)).length,0);
  const local=await app.inject({method:'POST',url:`/api/tasks/${task.id}/canvas-operations`,payload:{requestId:'local',expectedRevision:task.revision,
    node:{id:'text',type:'text.template',definitionVersion:1,position:{x:0,y:0},data:{label:'Text',config:{template:'Local'}}},run:true}});
  assert.equal(local.statusCode,200);assert.equal(local.json().run.modelSnapshot.localOnly,true);
});

test('model settings reject cross-origin mutation and unregistered addresses or secrets',async t=>{
  const {app,state}=await fixture(t);
  const payload={expectedVersion:0,catalogRevision:state.catalog.revision,bindings:state.catalog.defaults};
  assert.equal((await app.inject({method:'PATCH',url:'/api/model-settings',headers:{origin:'https://evil.example'},payload})).statusCode,403);
  assert.equal((await app.inject({method:'PATCH',url:'/api/model-settings',payload:{...payload,apiKey:'do-not-store'}})).statusCode,400);
  assert.equal((await app.inject({method:'PATCH',url:'/api/model-settings',payload:{...payload,bindings:{main:'https://evil.example'}}})).statusCode,400);
});

test('a malformed Agent snapshot with secret fields is rejected rather than persisted or returned',async t=>{
  const {app,task,state}=await fixture(t);state.leak=true;
  const response=await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{requestId:'leaked',message:'Plan'}});
  assert.equal(response.statusCode,503);assert.ok(!response.body.includes('should-never-enter-public-api'));
  assert.equal((await app.store.listRuns(task.id)).length,0);
});

test('capability checks require explicit live call budget and repeat request IDs do not resubmit',async t=>{
  const {app,state}=await fixture(t);
  const payload={requestId:'probe-one',profileId:'main-a',capability:'tools',live:true,maxCalls:2,catalogRevision:state.catalog.revision};
  assert.equal((await app.inject({method:'POST',url:'/api/model-checks',payload:{...payload,maxCalls:1}})).statusCode,400);
  const first=await app.inject({method:'POST',url:'/api/model-checks',payload});assert.equal(first.statusCode,200);
  assert.equal(first.json().status,'succeeded');
  const again=await app.inject({method:'POST',url:'/api/model-checks',payload});assert.equal(again.statusCode,200);
  assert.equal(again.json().id,first.json().id);assert.equal(state.checkCalls,1);
});

test('downstream preview is invalidated by model changes, while exact resend and locale switch keep original run',async t=>{
  const {models,state}=await fixture(t);const canvas=await canvasFixture(t,{models});await canvas.select('replacement');
  const preview=await canvas.plan();assert.ok(preview.modelSelection.token);
  const payload={requestId:'update-models',expectedRevision:1,contentId:slot,scopeHash:preview.scopeHash,
    modelSelectionToken:preview.modelSelection.token,nodeIds:['grid','final']};
  const save=(version:number,main:string)=>canvas.app.inject({method:'PATCH',url:'/api/model-settings',payload:{expectedVersion:version,catalogRevision:state.catalog.revision,bindings:{...state.catalog.defaults,main}}});
  assert.equal((await save(0,'main-b')).statusCode,200);
  const stale=await canvas.app.inject({method:'POST',url:'/api/tasks/project/canvas-updates',payload});
  assert.equal(stale.statusCode,409);assert.equal(stale.json().error.code,'CANVAS_MODEL_CHANGED');
  assert.equal((await canvas.app.store.getTask('project'))!.revision,1);
  const fresh=await canvas.plan();const accepted={...payload,modelSelectionToken:fresh.modelSelection.token};
  const first=await canvas.app.inject({method:'POST',url:'/api/tasks/project/canvas-updates',payload:accepted});assert.equal(first.statusCode,200);
  await save(1,'main-a');state.unavailable=true;
  const repeated=await canvas.app.inject({method:'POST',url:'/api/tasks/project/canvas-updates',headers:{'accept-language':'en'},payload:accepted});
  assert.equal(repeated.statusCode,200);assert.equal(repeated.json().run.id,first.json().run.id);
});

test('legacy queued model work without a captured selection cannot adopt current defaults during dispatch',async t=>{
  const {models}=await fixture(t);const canvas=await canvasFixture(t);
  const upgraded=await Store.open({databasePath:canvas.databasePath,fileStore:canvas.files,models});
  try{
    assert.equal(await upgraded.claimRun('initial'),false);
    assert.equal((await upgraded.getRun('initial'))!.status,'failed');
    assert.match((await upgraded.getRun('initial'))!.error??'',/模型/);
  }finally{await upgraded.close();}
});

test('actual vision receipts survive the event API and cannot claim a different captured visual model',async t=>{
  const {app,task}=await fixture(t);
  const root=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{requestId:'vision-root',message:'Inspect'}})).json().run;
  await app.store.claimRun(root.id);
  const observation={id:randomUUID(),snapshotId:root.modelSnapshot.id,profileId:'main-a',requestedProvider:'openai',requestedModel:'main-a',
    evidenceBoundary:'provider_request',images:[{pixelsSha256:'c'.repeat(64)}],status:'observed',submission:'sent',observation:'A square'};
  const post=(modelObservation:any,id:string)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${root.id}/events`,headers:{'x-internal-token':'fixture-internal'},
    payload:{id,type:'status',text:'Visual inspection observed',modelObservation}});
  const saved=await post(observation,'observation-one');assert.equal(saved.statusCode,200);
  assert.deepEqual(saved.json().modelObservation,observation);
  assert.equal((await post({...observation,profileId:'main-b'},'observation-bad')).statusCode,400);
  assert.equal((await post({...observation,apiKey:'must-not-store'},'observation-secret')).statusCode,400);
});

test('unexpected secret fields in capability responses are rejected before check history is saved',async t=>{
  const {app,state}=await fixture(t);state.unsafeCheck=true;
  const result=await app.inject({method:'POST',url:'/api/model-checks',payload:{requestId:'unsafe-check',profileId:'image-a',capability:'generate',live:true,maxCalls:1,catalogRevision:state.catalog.revision}});
  assert.equal(result.statusCode,200);assert.equal(result.json().status,'unknown');
  assert.ok(!result.body.includes('should-never-enter-check-history'));
  assert.ok(!(await app.inject('/api/model-settings')).body.includes('should-never-enter-check-history'));
});

test('manual node forms use the selected image model limits and do not retain Ark-only defaults',async t=>{
  const {app}=await fixture(t);
  const response=await app.inject('/api/node-definitions');assert.equal(response.statusCode,200);
  const generate=response.json().definitions.find((d:any)=>d.type==='image.generate');
  assert.equal(generate.defaults.config.size,'1024x1024');
  assert.equal(generate.capabilities.imageConstraints.maxReferenceImages,3);
  assert.equal(generate.capabilities.selectedModel.id,'image-a');
});

test('a local subset of a mixed downstream preview accepts its original model token and still rejects changed catalog',async t=>{
 const {models,state}=await fixture(t);
 const db={table:(name:string)=>name,one:async()=>undefined} as any;
 const preview=await models.preview(db,true);
 const run={operation:'export'} as any,input={run} as any;
 const snapshot=await models.capture(db,run,input,undefined,preview.token);
 assert.equal(snapshot.localOnly,true);
 state.catalog.revision='b'.repeat(64);
 await assert.rejects(models.capture(db,run,input,undefined,preview.token),(e:any)=>e.code==='CANVAS_MODEL_CHANGED');
});

test('legacy Ark catalog keeps supported existing default tier and custom-size controls',async t=>{
  const {app,state}=await fixture(t);state.catalog.legacy=true;
  state.catalog.profiles[2].capabilitySource='legacy_configuration';
  state.catalog.profiles[2].capabilities.supportedSizes=['1K','2K'];
  const result=(await app.inject('/api/node-definitions')).json().definitions[0];
  assert.equal(result.defaults.config.size,'2K');
  assert.equal(result.capabilities.imageConstraints.allowCustomSize,true);
});

test('production manual output captures models for every unpinned upstream dependency',async t=>{
 const {app,task}=await fixture(t);
 const make=(id:string,type:string,inputsValues:any)=>({id,type,definitionVersion:1,position:{x:0,y:0},data:{label:id,inputsValues,config:{size:'1024x1024',count:1}}});
 const patched=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:task.revision,operations:[
  {type:'add_node',node:make('image','image.generate',{prompt:{type:'constant',content:'synthetic'}})},
  {type:'add_node',node:make('final','output',{value:{type:'ref',content:['image','images']}})},
  {type:'set_edges',edges:[{sourceNodeID:'image',targetNodeID:'final'}]}
 ]}});assert.equal(patched.statusCode,200);
 const result=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:'final'}});
 assert.equal(result.statusCode,200);assert.equal(result.json().modelSnapshot.localOnly,false);assert.equal(result.json().modelSnapshot.profiles.imageGenerate.id,'image-a');
});

test('known-empty LLM image input requires main even when vision is disabled',async t=>{
 const {app,task,state}=await fixture(t);state.catalog.defaults.vision=null as any;
 const patched=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:task.revision,operations:[{type:'add_node',node:{id:'writer',type:'llm',position:{x:0,y:0},definitionVersion:1,data:{label:'writer',inputsValues:{prompt:{type:'constant',content:'write'},images:{type:'constant',content:[]}},config:{modelId:'default'}}}}]}});assert.equal(patched.statusCode,200);
 const result=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:'writer'}});
 assert.equal(result.statusCode,200);assert.equal(result.json().modelSnapshot.localOnly,false);assert.equal(result.json().modelSnapshot.profiles.main.id,'main-a');
});
