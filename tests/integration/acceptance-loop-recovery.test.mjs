// Synthetic real HTTP + native SDK integration. Never contacts an image provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApp} from '../../api/src/app.ts';
import {LocalFileStore} from '../../api/src/files.ts';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const python=process.env.CANVAS_TEST_PYTHON??(process.platform==='win32'?'python':'python3');
const token='acceptance-loop-offline-token';

for(const mode of ['correct','stalled','schema-stalled']) test(`native acceptance ${mode}: precise diagnostics and bounded progress before image submission`,{timeout:90000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'acceptance-loop-'));
  const files=new LocalFileStore(join(dir,'files'));
  const app=await createApp({databasePath:join(dir,'db'),fileStore:files,workerEnabled:false,internalToken:token});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  const call=async(method,url,payload)=>{
    const response=await app.inject({method,url,...(payload?{payload}:{}),headers:{'x-internal-token':token}});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  const task=await call('POST','/api/tasks',{requirement:'Make one image using the supplied original; preserve its real subject.'});
  const path=`/api/tasks/${task.id}`;
  const owner=(await call('POST',path+'/chat',{message:task.requirement,locale:'en'})).run;
  assert(await app.store.claimRun(owner.id));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmS8AAAAASUVORK5CYII=','base64');
  await files.save('fixture-original',png);
  await app.store.insertAsset({id:'fixture-original',taskId:task.id,kind:'source',filename:'original.png',mimeType:'image/png',url:'/api/assets/fixture-original/file',metadata:{storage:files.location('fixture-original',png)},createdAt:new Date().toISOString()});
  const old=await app.store.getTask(task.id);
  await call('PATCH',path+'/graph',{expectedRevision:old.revision,operations:[{type:'add_node',node:{id:'art',type:'image.generate',definitionVersion:1,position:{x:0,y:0},data:{label:'Artwork',config:{count:1,preserveReference:true,size:'2K'},inputsValues:{prompt:{type:'constant',content:'Preserve the original subject in a clear composition.'},references:{type:'constant',content:[{assetId:'fixture-original',mimeType:'image/png'}]}}}}}]});
  await app.listen({host:'127.0.0.1',port:0});
  const address=app.server.address();
  const stdout=await new Promise((accept,reject)=>{
    const child=spawn(python,['-u',join(repo,'tests/integration/acceptance_loop_driver.py'),mode,`http://127.0.0.1:${address.port}`,task.id,owner.id,join(dir,'checkpoint.sqlite')],{cwd:join(repo,'agent'),env:{...process.env,PYTHONPATH:join(repo,'agent'),PYTHONIOENCODING:'utf-8'}});
    let out='',err='';const timer=setTimeout(()=>{child.kill();reject(new Error('Native acceptance integration exceeded its deadline'));},75000);
    child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('close',code=>{clearTimeout(timer);code===0?accept(out):reject(new Error(`Native acceptance driver failed ${code}\n${out}\n${err}`));});
  });
  const result=JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(result.mode,mode);assert.equal(result.summaryCalls,1);
  assert.equal(result.facts.outputCount,0);assert.equal(result.facts.unknownSubmission,false);
  const snapshot=await app.store.projectSnapshot(task.id);
  const executions=snapshot.runs.filter(run=>run.operation==='execute');
  assert.equal(snapshot.assets.length,1);assert.equal(snapshot.assets[0].kind,'source');
  assert.equal(snapshot.nodeRuns.length,0,'admission is not a generated image');
  const goal=(await app.store.workspace(task.id)).goal;
  assert.notEqual(goal.status,'completed');
  const events=(await call('GET',path+'/conversation-events')).events;
  const failures=events.filter(event=>event.type==='tool.failed');
  assert(failures.length>0);assert(failures.every(event=>event.problem.submission==='not_sent'));
  if(mode==='correct'){
    assert.equal(result.diagnosticPath,'acceptance.items[0].mediaType');
    assert.equal(executions.length,1);assert.equal(executions[0].status,'queued');
    assert.equal(executions[0].parentRunId,owner.id);assert.equal(executions[0].planStepId,'make-art');
    assert.equal(goal.acceptance.items[0].mediaType,'image');
    assert.deepEqual(goal.acceptance.sourceMessageIds,[snapshot.task.messages.find(message=>message.role==='user'&&message.runId===owner.id).id]);
    assert.equal(result.facts.pending,true);assert.equal(result.facts.recoveryExhausted,false);
    assert.deepEqual(result.facts.failures,[]);
  }else{
    assert.equal(executions.length,0);assert.equal(goal.acceptance,undefined);
    assert(result.normalCalls<12,'rejected tool calls must end before recursion/token exhaustion');
    assert(result.facts.recoveryExhausted);assert(result.facts.failures.length>0);
    assert(events.some(event=>event.toolName==='recovery.diagnosing'));
    if(mode==='schema-stalled')assert(failures.every(event=>event.problem.code==='INVALID_PLAN'));
  }
});
