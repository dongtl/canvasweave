// Real production admission + Python Agent + loopback provider protocols. No paid calls.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {createServer as tcpServer} from 'node:net';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {createConfiguredApp} from '../../dist/app.js';
const root=fileURLToPath(new URL('../../../',import.meta.url));
const python=process.env.AGENT_PYTHON||join(root,'agent/.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
const out=join(root,'api/artifacts','models-'+Date.now());await mkdir(out,{recursive:true});
const env=Object.fromEntries(['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','HOME'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
const sha=raw=>createHash('sha256').update(raw).digest('hex'),pause=ms=>new Promise(r=>setTimeout(r,ms));
const constant=content=>({type:'constant',content});
const node=(id,type,inputsValues,config={})=>({id,type,definitionVersion:1,position:{x:0,y:0},data:{label:id,inputsValues,config}});
const receipts=[],errors=[],checks=[];let app,agent,provider,logs='',apiUrl;
execFileSync(python,['-c',"from PIL import Image;import sys;from pathlib import Path;p=Path(sys.argv[1]);[(Image.new('RGB',(96,64),c).save(p/(n+'.png'))) for n,c in [('upload','purple'),('gen','red'),('edit','blue'),('compose','green')]]",out],{env,windowsHide:true});
const files=Object.fromEntries(await Promise.all(['upload','gen','edit','compose'].map(async k=>[k,await readFile(join(out,k+'.png'))])));
let imageCount=0,inspectAsset;
try{
 provider=createServer(async(req,res)=>{try{
  const parts=[];for await(const p of req)parts.push(p);const raw=Buffer.concat(parts),auth=req.headers.authorization,google=req.headers['x-goog-api-key'];
  const multipart=String(req.headers['content-type']).startsWith('multipart/');
  let body,images=[];
  if(multipart){const form=await new Request('http://loopback',{method:'POST',headers:req.headers,body:raw}).formData();body=Object.fromEntries([...form].filter(([,v])=>typeof v==='string'));images=await Promise.all(form.getAll('image[]').map(async f=>Buffer.from(await f.arrayBuffer())));}
  else body=JSON.parse(raw||'{}');
  const record={path:req.url,model:body.model,hashes:images.map(sha),auth,google,body};receipts.push(record);
  if(req.url==='/v1/chat/completions'){
   assert.equal(auth,'Bearer synthetic-main-key');assert.equal(body.model,'main-local');
   let message={role:'assistant',content:'Acknowledged. The selected versions stay unchanged.'};
   if(inspectAsset&&body.messages.at(-1).role==='user'&&typeof body.messages.at(-1).content==='string'&&body.messages.at(-1).content.startsWith('INSPECT_SELECTED_CANDIDATE:'))message={role:'assistant',content:'',tool_calls:[{id:'inspect-selected',type:'function',function:{name:'view_workspace_image',arguments:JSON.stringify({asset_id:inspectAsset})}}]};
   if(body.tools?.some(t=>t.function.name==='model_check_echo')&&(body.messages.at(-1).role!=='tool'||['any','required'].includes(body.tool_choice)))message={role:'assistant',content:'',tool_calls:[{id:'probe',type:'function',function:{name:'model_check_echo',arguments:'{"value":"canvasweave-probe"}'}}]};
   res.setHeader('content-type',body.stream?'text/event-stream':'application/json');
   if(body.stream){const delta={...message,...(message.tool_calls?{tool_calls:message.tool_calls.map((t,index)=>({...t,index}))}:{})};res.end('data: '+JSON.stringify({id:'local-chat',object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({id:'local-chat',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:message.tool_calls?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');}
   else res.end(JSON.stringify({id:'local-chat',object:'chat.completion',model:body.model,choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}));return;
  }
  if(req.url.includes('vision-local:generateContent')){
   assert.equal(google,'synthetic-vision-key');const inputs=body.contents.flatMap(c=>c.parts??[]).filter(p=>p.inlineData||p.inline_data);assert(inputs.length>0);record.hashes=inputs.map(p=>sha(Buffer.from((p.inlineData??p.inline_data).data,'base64')));
   res.setHeader('content-type','application/json');res.end(JSON.stringify({candidates:[{index:0,content:{role:'model',parts:[{text:'The supplied synthetic card has a solid color.'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:5,totalTokenCount:15},modelVersion:'vision-local'}));return;
  }
  if(req.url==='/v1/images/generations'||req.url==='/v1/images/edits'){
   assert.equal(auth,'Bearer synthetic-image-key');assert(['image-local','edit-local'].includes(body.model));imageCount++;
   if(String(body.prompt).includes('UNKNOWN_SINGLE_ATTEMPT')){res.writeHead(500,{'content-type':'application/json'});res.end('{"error":{"code":"internal"}}');return;}
   const result=images.length>1?files.compose:images.length?files.edit:files.gen;
   res.setHeader('content-type','application/json');res.setHeader('x-request-id','synthetic-'+imageCount);res.end(JSON.stringify({model:body.model,data:[{b64_json:result.toString('base64')}]}));return;
  }
  throw Error('Unexpected model route '+req.url);
 }catch(e){errors.push(e.message);res.writeHead(400,{'content-type':'application/json'});res.end('{"error":{"code":"fixture_error"}}');}});
 await new Promise(r=>provider.listen(0,'127.0.0.1',r));const modelUrl='http://127.0.0.1:'+provider.address().port;
 const listener=tcpServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));const port=listener.address().port;await new Promise(r=>listener.close(r));const agentUrl='http://127.0.0.1:'+port,token='synthetic-internal-'+randomUUID();
 const profiles={schemaVersion:1,connections:[
  {id:'chat',mode:'direct',provider:'openai',baseUrl:modelUrl+'/v1',credentialEnv:'MAIN_TEST_KEY'},
  {id:'vision',mode:'direct',provider:'gemini',baseUrl:modelUrl+'/v1beta',credentialEnv:'VISION_TEST_KEY'},
  {id:'images',mode:'direct',provider:'openai',baseUrl:modelUrl+'/v1',credentialEnv:'IMAGE_TEST_KEY'}],profiles:[
  {id:'main',label:'Synthetic chat',connectionId:'chat',model:'main-local',apiFlavor:'chat_completions',capabilities:{tools:true,vision:false}},
  {id:'vision',label:'Synthetic vision',connectionId:'vision',model:'vision-local',apiFlavor:'gemini_generate_content',capabilities:{vision:true,maxInputImages:4}},
  ...['image','edit'].map(id=>({id,label:'Synthetic '+id,connectionId:'images',model:id+'-local',apiFlavor:'openai_images',capabilities:{generate:true,edit:true,references:true,maxReferenceImages:4,supportedSizes:['1024x1024']}}))
 ],defaults:{main:'main',vision:'vision',imageGenerate:'image',imageEdit:'edit'}};
 await writeFile(join(out,'profiles.json'),JSON.stringify(profiles));await writeFile(join(out,'empty.env'),'');
 app=await createConfiguredApp({databasePath:join(out,'test.sqlite'),storagePath:join(out,'files'),internalToken:token,agentUrl,workerEnabled:true,workerPollIntervalMs:50,agentTimeoutMs:60000});
 apiUrl=await app.listen({host:'127.0.0.1',port:0});await app.startWorker();
 agent=spawn(python,['-m','uvicorn','agent.main:app','--host','127.0.0.1','--port',String(port),'--no-access-log'],{cwd:join(root,'agent'),windowsHide:true,env:{...env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',APP_ENV:'local',LANGSMITH_TRACING:'false',PLATFORM_ENV_FILE:join(out,'empty.env'),MODELS_ENV_FILE:'',MODEL_PROFILES_FILE:join(out,'profiles.json'),MAIN_TEST_KEY:'synthetic-main-key',VISION_TEST_KEY:'synthetic-vision-key',IMAGE_TEST_KEY:'synthetic-image-key',BUSINESS_API_URL:apiUrl,INTERNAL_TOKEN:token,AGENT_CHECKPOINT_PATH:join(out,'checkpoint.sqlite'),LOG_DIR:join(out,'logs'),...(process.env.AGENT_FONT_PATH?{AGENT_FONT_PATH:process.env.AGENT_FONT_PATH}:{})},stdio:['ignore','pipe','pipe']});
 agent.stdout.on('data',d=>logs+=d);agent.stderr.on('data',d=>logs+=d);
 for(let i=0;i<120;i++){try{if((await fetch(agentUrl+'/ready')).ok)break;}catch{}if(agent.exitCode!==null)throw Error('Agent exited');await pause(200);}
 const request=async(path,method='GET',body,expected=200)=>{const r=await fetch(apiUrl+path,{method,headers:{'content-type':'application/json','accept-language':'en'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await r.json();assert.equal(r.status,expected,JSON.stringify(value));return value;};
 const settings=await request('/api/model-settings');assert.equal(receipts.length,0);
 for(const [profileId,capability,maxCalls] of [['main','tools',2],['vision','vision',1],['image','references',1]]){
  const check=await request('/api/model-checks','POST',{requestId:randomUUID(),profileId,capability,maxCalls,live:true,catalogRevision:settings.catalog.revision});assert.equal(check.status,'succeeded',JSON.stringify(check));assert.equal(check.calls,maxCalls);
 }checks.push('Actual OpenAI tool round trip, Gemini vision SDK and multipart reference adapter');
 const task=await request('/api/tasks','POST',{title:'Synthetic multi-model flow',requirement:'Generation, replacement, editing, composition and local delivery'}),id=task.id;
 const snapshot=()=>request('/api/tasks/'+id),file=async assetId=>Buffer.from(await(await fetch(apiUrl+'/api/assets/'+assetId+'/file')).arrayBuffer());
 const patch=async operations=>request('/api/tasks/'+id+'/graph','PATCH',{expectedRevision:(await snapshot()).task.revision,operations});
 const settle=async run=>{for(let i=0;i<400;i++){const s=await snapshot(),r=s.runs.find(x=>x.id===run.id);if(!['running','queued'].includes(r.status))return {s,r};await pause(100);}throw Error('Run timeout '+run.id);};
 const execute=async nodeId=>{const run=await request('/api/tasks/'+id+'/runs','POST',{operation:'execute',scope:nodeId?'node':'all',...(nodeId?{nodeId}:{})});const result=await settle(run);assert.equal(result.r.status,'succeeded',JSON.stringify(result.r));return result;};
 const chat=async(message,contextRefs=[])=>{const body={requestId:randomUUID(),message,contextRefs,locale:'en'},result=await request('/api/tasks/'+id+'/chat','POST',body);const replay=await request('/api/tasks/'+id+'/chat','POST',body);assert.equal(result.run.id,replay.run.id);const done=await settle(result.run);assert.equal(done.r.status,'succeeded',JSON.stringify(done.r));return done;};
 await chat('Please only acknowledge this plan: I will generate two pictures manually, choose versions, and then combine them. Do not execute tools in this conversation.');
 await patch(['a','b'].map(n=>({type:'add_node',node:node(n,'image.generate',{prompt:constant('Synthetic scene '+n)},{size:'1024x1024',count:1})})));
 let before=imageCount,{s}=await execute();assert.equal(imageCount-before,2);const original=s.assets.filter(a=>a.kind==='generated');assert.equal(original.length,2);assert(s.runs.at(-1).modelSnapshot.id);assert(s.nodeRuns.filter(n=>n.nodeType==='image.generate').every(n=>n.modelReceipt?.requestedModel==='image-local'));checks.push('Two independent generations with captured model and persisted receipts');
 const form=new FormData();form.append('files',new Blob([files.upload],{type:'image/png'}),'synthetic-upload.png');const uploaded=await(await fetch(apiUrl+'/api/tasks/'+id+'/uploads',{method:'POST',body:form})).json();const upload=(await snapshot()).assets.find(a=>a.filename==='synthetic-upload.png');assert(upload,JSON.stringify(uploaded));
 let view=(await snapshot()).canvasImages.find(x=>x.nodeId==='a');const contentId=view.id,url='/api/tasks/'+id+'/canvas-images/'+encodeURIComponent(contentId);
 const choose=async assetId=>{const snap=await snapshot(),current=snap.canvasImages.find(x=>x.id===contentId);return request(url+'/select','POST',{requestId:randomUUID(),expectedRevision:snap.task.revision,expectedCurrentAssetId:current.current.assetId,assetId});};
 before=imageCount;await choose(upload.id);assert.equal(imageCount,before);assert.equal(sha(await file(upload.id)),sha(files.upload));checks.push('Uploaded image replaces slot exactly, with zero model calls');
 const edit=await request(url+'/edit','POST',{requestId:randomUUID(),expectedRevision:(await snapshot()).task.revision,baseAssetId:upload.id,prompt:'Change the card to blue; keep the original',size:'1024x1024'});let edited=await settle(edit.run);assert.equal(edited.r.status,'succeeded',JSON.stringify(edited.r));assert.equal(imageCount,before+1);assert.equal(receipts.filter(r=>r.path.includes('/images/')).at(-1).model,'edit-local');assert.deepEqual(receipts.filter(r=>r.path.includes('/images/')).at(-1).hashes,[sha(files.upload)]);
 const candidate=edited.s.assets.find(a=>a.nodeId===edit.nodeId&&a.kind==='generated');assert(candidate);assert.equal(edited.s.canvasImages.find(x=>x.id===contentId).current.assetId,upload.id);assert(original.every(a=>edited.s.assets.some(b=>b.id===a.id)));await choose(candidate.id);checks.push('Targeted edit uses captured editing model and original bytes; selection and old versions preserved');
 const seenVision=receipts.filter(r=>r.path.includes('vision-local:')).length;
 inspectAsset=candidate.id;await chat('INSPECT_SELECTED_CANDIDATE: Please inspect the attached selected candidate and only acknowledge it. I will submit the composition manually; do not create more images.',[{assetId:candidate.id,version:candidate.version}]);
 assert(receipts.filter(r=>r.path.includes('vision-local:')).length>seenVision);
 assert(receipts.filter(r=>r.model==='main-local').every(r=>!r.body.messages.some(m=>Array.isArray(m.content)&&m.content.some(p=>p.type==='image_url'))));checks.push('Intermediate chat routes actual image pixels to vision and textual observations to text-only main; exact resend reuses run');
 const priorVisualCalls=receipts.filter(r=>r.path.includes('vision-local:')).length;await chat('Continue in text only. Keep the current selection; do not inspect images or create outputs.');assert.equal(receipts.filter(r=>r.path.includes('vision-local:')).length,priorVisualCalls,'Historical observations must be reused without another visual submission');checks.push('Plain follow-up reuses checkpointed visual projection with zero new vision calls');
 const other=(await snapshot()).canvasImages.find(x=>x.nodeId==='b').current;
 const refs=[{assetId:candidate.id,version:candidate.version},{assetId:other.assetId,version:other.assetVersion??other.version}];
 await patch([{type:'add_node',node:node('composition','image.generate',{prompt:constant('Combine only these two selected versions'),references:constant(refs)},{size:'1024x1024',count:1,preserveReference:true})}]);
 before=imageCount;const composed=await execute('composition');assert.equal(imageCount,before+1);assert.deepEqual(receipts.filter(r=>r.path.includes('/images/')).at(-1).hashes,await Promise.all(refs.map(async r=>sha(await file(r.assetId)))));const composition=composed.s.assets.find(a=>a.nodeId==='composition');assert(composition);checks.push('Composition sends exactly the two chosen image versions in order');
 const initialLayout=await request('/api/tasks/'+id+'/canvas-operations','POST',{requestId:randomUUID(),expectedRevision:(await snapshot()).task.revision,node:node('layout','image.layout',{image:{type:'ref',content:['a','images','0']},title:constant('山海来信 / Across the sea'),caption:constant('本地排版 · Local layout')},{width:320,height:480}),edges:[{sourceNodeID:'a',targetNodeID:'layout'}],expectedImages:[{contentId,assetId:candidate.id,version:candidate.version}],run:true});
 const firstLayout=await settle(initialLayout.run);assert.equal(firstLayout.r.status,'succeeded',JSON.stringify(firstLayout.r));
 // Canvas operations reuse selected upstream outputs and do not replay generation.
 const snap=await snapshot();const layoutNode=node('local-layout','image.layout',{image:constant(refs[0]),title:constant('山海来信 / Across the sea'),caption:constant('本地排版 · Local layout')},{width:320,height:480});
 before=imageCount;const local=await request('/api/tasks/'+id+'/canvas-operations','POST',{requestId:randomUUID(),expectedRevision:snap.task.revision,node:layoutNode,run:true});const localResult=await settle(local.run);assert.equal(localResult.r.status,'succeeded',JSON.stringify(localResult.r));assert.equal(localResult.r.modelSnapshot.localOnly,true);assert.equal(imageCount,before);
 const layout=localResult.s.assets.find(a=>a.nodeId==='local-layout');assert(layout);await writeFile(join(out,'local-layout.png'),await file(layout.id));
 await choose(upload.id);const plan=(await request('/api/tasks/'+id+'/canvas-updates?'+new URLSearchParams({contentId}))).plan;assert(plan.items.some(x=>x.nodeId==='layout'));const updated=await request('/api/tasks/'+id+'/canvas-updates','POST',{requestId:randomUUID(),expectedRevision:(await snapshot()).task.revision,contentId,scopeHash:plan.scopeHash,modelSelectionToken:plan.modelSelection.token,nodeIds:['layout']});const updatedResult=await settle(updated.run);assert.equal(updatedResult.r.status,'succeeded',JSON.stringify(updatedResult.r));assert.equal(imageCount,before);checks.push('Local bilingual layout and selected downstream update make zero image calls');
 const exporter=node('export','tool.export',{files:constant([{assetId:layout.id,version:layout.version},{assetId:composition.id,version:composition.version}]),text:constant('Synthetic delivery / 合成交付')});
 const exported=await request('/api/tasks/'+id+'/canvas-operations','POST',{requestId:randomUUID(),expectedRevision:(await snapshot()).task.revision,node:exporter,run:true});const exportResult=await settle(exported.run);assert.equal(exportResult.r.status,'succeeded',JSON.stringify(exportResult.r));assert.equal(imageCount,before);assert.equal(exportResult.r.modelSnapshot.localOnly,true);const zip=exportResult.s.assets.find(a=>a.nodeId==='export');await writeFile(join(out,'delivery.zip'),await file(zip.id));checks.push('Selected files exported locally without model calls');
 execFileSync(python,['-c',"from PIL import Image;from pathlib import Path;import zipfile,sys;p=Path(sys.argv[1]);assert Image.open(p/'local-layout.png').size==(320,480);z=zipfile.ZipFile(p/'delivery.zip');assert len([n for n in z.namelist() if n.endswith('.png')])==2;assert any(n.endswith('.docx') for n in z.namelist())",out],{env,windowsHide:true});
 // A visual LLM node crosses the real Gemini SDK and persists its observation.
 await patch([{type:'add_node',node:node('inspect','llm',{prompt:constant('Describe the uploaded image.'),images:constant([{assetId:upload.id}])})}]);const inspected=await execute('inspect');const events=(await request('/api/tasks/'+id+'/conversation-events')).events;assert(events.some(e=>e.modelObservation?.status==='observed'&&e.modelObservation.profileId==='vision'));checks.push('Visual node routes pixels to separate Gemini profile and persists observation');
 await patch([{type:'add_node',node:node('unknown','image.generate',{prompt:constant('UNKNOWN_SINGLE_ATTEMPT')},{size:'1024x1024',count:1})}]);before=imageCount;const unknownRun=await request('/api/tasks/'+id+'/runs','POST',{operation:'execute',scope:'node',nodeId:'unknown'});const unknown=await settle(unknownRun);assert.equal(unknown.r.status,'unknown');await pause(500);assert.equal(imageCount,before+1);checks.push('Accepted request with server error stays unknown after exactly one image submission');
 // Settle the prior synthetic goal before measuring a different task's calls.
 // Its pending unknown-result coordinator retains its own captured chat model.
 await request('/api/tasks/'+id+'/goal/stop','POST',{});
 let quiet=0,observedRequests=receipts.length;
 for(let attempt=0;attempt<100&&quiet<3;attempt++){
  const state=await snapshot();
  if(state.runs.some(run=>['queued','running'].includes(run.status))||receipts.length!==observedRequests)quiet=0;
  else quiet++;
  observedRequests=receipts.length;await pause(100);
 }
 assert.equal(quiet,3,'Prior coordinator must settle before isolated legacy checks');
 // Older projects must use the same purpose isolation as the current canvas.
 for(const strategy of ['edit','preserve']){
  const legacy=await request('/api/tasks','POST',{title:'Synthetic legacy '+strategy,requirement:'Run the prepared image step only'});
  const inputForm=new FormData();inputForm.append('files',new Blob([files.upload],{type:'image/png'}),'legacy-source.png');
  assert.equal((await fetch(apiUrl+'/api/tasks/'+legacy.id+'/uploads',{method:'POST',body:inputForm})).status,200);
  const state=await request('/api/tasks/'+legacy.id),source=state.assets.find(asset=>asset.kind==='source');assert(source);
  const oldNode=(id,type,data)=>({id,type,position:{x:0,y:0},data:{label:id,...data}});
  await app.store.updateTask(legacy.id,state.task.revision,current=>({...current,revision:current.revision+1,updatedAt:new Date().toISOString(),graph:{nodes:[
    oldNode(source.nodeId,'source',{extractionStatus:'complete',assetId:source.id}),
    oldNode('prepared-plan','plan',{facts:[{id:'known',text:'Synthetic fact'}]}),
    oldNode('legacy-image','image',{strategy,prompt:'Synthetic legacy edit',title:'',caption:'',sourceIds:[source.id]})
   ],edges:[{sourceNodeID:source.nodeId,targetNodeID:'prepared-plan'},{sourceNodeID:'prepared-plan',targetNodeID:'legacy-image'}]}}));
  const prefs=await request('/api/model-settings');
  await request('/api/model-settings','PATCH',{expectedVersion:prefs.version,catalogRevision:prefs.catalog.revision,
    bindings:{main:null,vision:null,imageGenerate:null,imageEdit:strategy==='edit'?'edit':null}});
  const beforeRequests=receipts.length,beforeImages=imageCount;
  const run=await request('/api/tasks/'+legacy.id+'/runs','POST',{operation:'generate',nodeId:'legacy-image'});
  let settled;
  for(let attempt=0;attempt<400;attempt++){
   const snapshot=await request('/api/tasks/'+legacy.id);const saved=snapshot.runs.find(item=>item.id===run.id);
   if(!['running','queued'].includes(saved.status)){settled={snapshot,run:saved};break;}await pause(100);
  }
  assert(settled,'Legacy operation timed out');assert.equal(settled.run.status,'succeeded',JSON.stringify(settled.run));
  assert.equal(imageCount-beforeImages,strategy==='edit'?1:0);
  assert.equal(receipts.length-beforeRequests,strategy==='edit'?1:0,'Prepared legacy images must not invoke chat or vision');
  if(strategy==='preserve')assert.equal(settled.run.modelSnapshot.localOnly,true);
  else assert.equal(settled.run.modelSnapshot.profiles.imageEdit.model,'edit-local');
  assert(settled.snapshot.assets.some(asset=>asset.kind==='layout'&&asset.nodeId==='legacy-image'));
  checks.push(strategy==='edit'?'Prepared legacy edit works with only imageEdit enabled':'Prepared legacy preservation works with every model disabled');
 }
 assert.deepEqual(errors,[]);await writeFile(join(out,'report.json'),JSON.stringify({checks,imageCount,errors,receipts:receipts.map(({auth,google,body,...r})=>r)},null,2));console.log(JSON.stringify({out,checks,imageCount,errors}));
}finally{
 await writeFile(join(out,'synthetic-protocol-trace.json'),JSON.stringify(receipts,null,2));
 if(agent&&agent.exitCode===null){agent.kill();await Promise.race([new Promise(r=>agent.once('exit',r)),pause(5000)]);}
 await app?.close();await new Promise(r=>provider?provider.close(r):r());await writeFile(join(out,'agent.log'),logs);
}
