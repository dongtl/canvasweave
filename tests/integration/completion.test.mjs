// Real isolated HTTP API + native SDK + reopened SQLite checkpoint; no provider calls.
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

test('reviewed completion survives rejected plan mutation and reopened native continuation without generation', {timeout:120000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'completion-harness-'));
  const files=new LocalFileStore(join(dir,'files'));
  const app=await createApp({databasePath:join(dir,'db'),fileStore:files,workerEnabled:false,internalToken:'completion-test-token'});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Create one image, then inspect and preserve the saved result.'}})).json();
  const path=`/api/tasks/${task.id}`;
  const call=async(method,url,payload)=>{
    const response=await app.inject({method,url,...(payload?{payload}:{}),headers:{'x-internal-token':'completion-test-token'}});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  const owner=(await call('POST',path+'/chat',{message:'Create one image, then inspect and preserve the saved result.',locale:'en'})).run;
  assert(await app.store.claimRun(owner.id));
  const current=await app.store.getTask(task.id);
  await call('PATCH',path+'/graph',{expectedRevision:current.revision,operations:[
    {type:'add_node',node:{id:'note',type:'input',position:{x:0,y:0},data:{label:'Note'}}},
    {type:'add_node',node:{id:'image',type:'image.generate',position:{x:400,y:0},data:{label:'Image',inputsValues:{prompt:{type:'constant',content:'Offline fixture'}}}}},
    {type:'set_edges',edges:[{sourceNodeID:'note',targetNodeID:'image'}]},
  ]});
  await call('POST',`/internal/tasks/${task.id}/goal`,{parentRunId:owner.id,plan:[{id:'produce',title:'Produce image',nodeIds:['note','image'],runIds:[],status:'planned'}],acceptance:{
    schemaVersion:1,revision:1,sourceMessageIds:[current.messages[0].id],
    items:[{id:'art',description:'An image',role:'final',mediaType:'image',expectedCount:1,production:'independent',checks:[{id:'visible',kind:'visual',scope:'output',description:'The image has visible pixels'}]}],
    bindings:[{itemId:'art',nodeId:'image',output:'images'}],
  }});
  const execution=await call('POST',path+'/runs',{operation:'execute',scope:'all'});
  assert(await app.store.claimRun(execution.id));
  await app.store.finishRun(owner.id,'succeeded');
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmS8AAAAASUVORK5CYII=','base64');
  await files.save('saved-image',png);
  await app.store.insertAsset({id:'saved-image',taskId:task.id,kind:'generated',nodeId:'image',version:1,filename:'offline.png',mimeType:'image/png',url:'/api/assets/saved-image/file',metadata:{storage:files.location('saved-image',png)},createdAt:new Date().toISOString()});
  const stamp=new Date().toISOString();
  for(const [nodeId,nodeType,inputs,outputs] of [
    ['note','input',{},{}],['image','image.generate',{prompt:'Offline fixture'},{images:[{assetId:'saved-image',version:1}]}],
  ]) await app.store.upsertNodeRun({id:'record-'+nodeId,runId:execution.id,taskId:task.id,nodeId,nodeType,definitionVersion:1,status:'succeeded',inputs,outputs,startedAt:stamp,finishedAt:stamp});
  await app.store.finishRun(execution.id,'succeeded');
  const resume=await app.store.nextQueued('chat');
  assert.equal(resume.operation,'resume');assert(await app.store.claimRun(resume.id));
  const started=await call('POST',`/internal/tasks/${task.id}/delivery/sessions`,{parentRunId:resume.id,requestKind:'automatic'});
  for(const batch of started.session.batches){
    const base=`/internal/tasks/${task.id}/delivery/sessions/${started.session.id}`;
    await call('POST',base+'/observations',{parentRunId:resume.id,batchId:batch.id,images:batch.images});
    await call('POST',base+'/reviews',{parentRunId:resume.id,batchId:batch.id,results:batch.assignments.map(({itemId,checkId})=>({itemId,checkId,verdict:'passed',findings:['Inspected the offline fixture']}))});
  }
  assert.equal((await app.store.deliveryReport(task.id)).status,'ready');
  const before=await app.store.projectSnapshot(task.id);
  await app.listen({host:'127.0.0.1',port:0});
  const address=app.server.address();
  const result=await new Promise((accept,reject)=>{
    const child=spawn(python,['-u',join(repo,'tests/integration/completion_driver.py'),`http://127.0.0.1:${address.port}`,task.id,resume.id,join(dir,'checkpoint.sqlite')],{
      cwd:join(repo,'agent'),windowsHide:true,
      env:{...process.env,PYTHONPATH:join(repo,'agent'),PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1',LANGSMITH_TRACING:'false',LANGCHAIN_TRACING_V2:'false'},
      stdio:['ignore','pipe','pipe'],
    });
    let stdout='',stderr='';child.stdout.on('data',x=>{stdout+=x.toString();});child.stderr.on('data',x=>{stderr+=x.toString();});
    child.on('error',reject);child.on('close',code=>code===0?accept(stdout):reject(new Error(`offline completion exited ${code}: ${stderr.slice(-5000)}\n${stdout.slice(-1500)}`)));
    t.after(()=>{if(child.exitCode===null)child.kill();});
  });
  assert.match(String(result),/COMPLETION_HARNESS_INTEGRATION_OK/);
  const history=await call('GET',path+'/conversation-events');
  const summaries=history.events.filter(event=>event.toolName==='delivery.task_summary');
  assert.equal(summaries.length,1);
  assert.equal(summaries[0].runId,resume.id);
  assert.equal(summaries[0].summaryEvidence.goalId,resume.goalId);
  assert.match(summaries[0].summaryEvidence.signature,/^[a-f0-9]{64}$/);
  const savedSummary=(await app.store.getTask(task.id)).messages.filter(message=>message.role==='assistant'&&message.runId===resume.id).at(-1);
  assert.equal(savedSummary.text,'The image is saved on the canvas. The checks are complete; you can continue editing it.');
  assert(!history.events.some(event=>event.type==='text.delta'&&event.text.includes('The goal remains open.')));
  await app.store.finishRun(resume.id,'succeeded');
  const after=await app.store.projectSnapshot(task.id);
  assert.equal(after.runs.length,before.runs.length,'completion admits no new execution');
  assert.deepEqual(after.assets.map(x=>x.id),before.assets.map(x=>x.id));
  const workspace=await app.store.workspace(task.id);
  assert.equal(workspace.goal.status,'completed');
  const activity=await app.store.activityDetail(task.id,'goal:'+resume.goalId);
  assert.equal(activity.status,'succeeded');assert.equal(activity.unresolvedSubmission,false);
  assert.equal(summaries[0].summaryEvidence.signature,activity.reportSignature,'normal coordinator finalization must not stale its summary');
  const context=await call('GET',path+'/canvas-context?includeDetails=true');
  assert.equal(context.control.goal.plan[0].status,'succeeded');
});
