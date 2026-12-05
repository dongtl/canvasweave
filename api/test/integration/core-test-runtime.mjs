// Isolated API + real Python Agent, with optional explicit real-provider config.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:net';
import {mkdir,readFile,writeFile,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {fontEnvironment} from './font-config.mjs';
import {createApp,createConfiguredApp} from '../../dist/app.js';

export const root=fileURLToPath(new URL('../../../',import.meta.url));
export const python=process.env.AGENT_PYTHON||join(root,'agent/.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
export const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const digest=raw=>createHash('sha256').update(raw).digest('hex');
const inherited=Object.fromEntries(['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','HOME'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));

export async function startCoreRuntime({name,real=false,modelUrl,workerEnabled=true,configuredModels=false,agentTimeoutMs=real?1200000:60000}={}) {
  const modelFile=real?resolve(process.env.REAL_MODELS_ENV_FILE??''):undefined;
  if(real) {assert(process.env.REAL_MODELS_ENV_FILE,'Real-provider tests require explicit REAL_MODELS_ENV_FILE');await access(modelFile);}
  else assert(modelUrl,'Offline tests require a loopback model guard');
  const out=join(root,'api/artifacts',`${name}-${Date.now()}`);
  await mkdir(out,{recursive:true});await writeFile(join(out,'empty.env'),'');
  execFileSync(python,['test/integration/make-core-fixtures.py',out],{cwd:join(root,'api'),windowsHide:true,env:{...inherited,PYTHONUTF8:'1'},stdio:'ignore'});
  const manifest=JSON.parse(await readFile(join(out,'manifest.json'),'utf8'));
  const token='isolated-'+randomUUID();
  let app,child,logs='',apiUrl,agentUrl;
  const runtime={out,manifest,token,get app(){return app},get apiUrl(){return apiUrl},get agentUrl(){return agentUrl},get logs(){return logs},request,upload,snapshot,evidence,settled,chat,save,close,start,restart};
  async function save(name,value){await writeFile(join(out,name+'.json'),JSON.stringify(value,null,2));}
  async function request(path,method='GET',payload){
    const response=await fetch(apiUrl+path,{method,signal:AbortSignal.timeout(30000),...(payload===undefined?{}:{headers:{'content-type':'application/json'},body:JSON.stringify(payload)})});
    const body=await response.json();
    assert.equal(response.status,200,`${method} ${path}: ${JSON.stringify(body)}`);return body;
  }
  async function upload(taskId,cases){
    const form=new FormData();
    for(const item of cases)form.append('files',new Blob([await readFile(join(out,item.file))],{type:item.mime}),item.file);
    const response=await fetch(apiUrl+`/api/tasks/${taskId}/uploads`,{method:'POST',body:form});
    const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));
    assert.equal((await snapshot(taskId)).runs.length,0,'Uploading must not trigger execution');return body;
  }
  async function snapshot(taskId){return request('/api/tasks/'+taskId);}
  async function evidence(taskId,label){
    const result={snapshot:await snapshot(taskId),workspace:await request(`/api/tasks/${taskId}/workspace`),events:await request(`/api/tasks/${taskId}/conversation-events`)};
    await save(label,result);return result;
  }
  async function settled(taskId,label,{timeoutMs=real?20*60*1000:60000,runId}={}){
    const end=Date.now()+timeoutMs;let previous='';
    while(Date.now()<end){
      const state=await snapshot(taskId);
      const runs=runId?state.runs.filter(run=>run.id===runId):state.runs;
      assert(!runs.some(run=>run.status==='unknown'),'Unknown paid outcome: retained without resubmission');
      const summary=JSON.stringify({runs:runs.map(run=>[run.operation,run.status]),nodes:state.task.graph.nodes.map(node=>node.type),images:state.assets.filter(asset=>asset.kind==='generated').length});
      if(previous!==summary){console.log(JSON.stringify({stage:label,state:JSON.parse(summary)}));previous=summary;}
      if(runs.length&&!runs.some(run=>['queued','running'].includes(run.status)))return evidence(taskId,label);
      await pause(real?1500:100);
    }
    throw Error('Observation deadline reached; inspect existing records before any further submission');
  }
  async function chat(taskId,message,options={}){
    const input={message,requestId:randomUUID(),...options};
    const result=await request(`/api/tasks/${taskId}/chat`,'POST',input);
    const replay=await request(`/api/tasks/${taskId}/chat`,'POST',input);
    assert.equal(result.run.id,replay.run.id);return result.run;
  }
  async function start(){
    const listener=createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
    const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));agentUrl='http://127.0.0.1:'+port;
    app=await (configuredModels?createConfiguredApp:createApp)({databasePath:join(out,'business.sqlite'),storagePath:join(out,'files'),internalToken:token,
      agentUrl,workerEnabled,workerPollIntervalMs:100,agentTimeoutMs});
    apiUrl=await app.listen({host:'127.0.0.1',port:0});await app.startWorker();
    child=spawn(python,['-m','uvicorn','agent.main:app','--host','127.0.0.1','--port',String(port),'--no-access-log'],{
      cwd:join(root,'agent'),windowsHide:true,env:{...inherited,APP_ENV:'local',PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',LANGSMITH_TRACING:'false',
        PLATFORM_ENV_FILE:join(out,'empty.env'),MODELS_ENV_FILE:modelFile??'',BUSINESS_API_URL:apiUrl,INTERNAL_TOKEN:token,
        ...(real?{}:{VOLCENGINE_API_KEY:'local-fake-key',ARK_BASE_URL:modelUrl}),
        AGENT_CHECKPOINT_PATH:join(out,'checkpoint.sqlite'),LOG_DIR:join(out,'agent-logs'),...fontEnvironment()},
      stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',data=>{logs+=data});child.stderr.on('data',data=>{logs+=data});
    let spawnError;child.once('error',error=>{spawnError=error});let ready=false;
    for(let i=0;i<100;i++){
      try{ready=(await fetch(agentUrl+'/ready',{signal:AbortSignal.timeout(2000)})).ok;}catch{}
      if(ready||spawnError||child.exitCode!==null)break;await pause(300);
    }
    assert(ready,'Isolated Agent did not become ready');
  }
  async function close(){
    if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(resolve=>child.once('exit',resolve)),pause(5000)]);}
    await app?.close();await writeFile(join(out,'agent-process.log'),logs);
  }
  async function restart(){await close();await start();}
  try{await start();return runtime;}catch(error){await close();throw error;}
}
