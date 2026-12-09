// Real isolated HTTP + native SDK + compacted/reopened SQLite checkpoints. No provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApp} from '../../api/src/app.ts';
import {LocalFileStore} from '../../api/src/files.ts';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const python=process.env.CANVAS_TEST_PYTHON??(process.platform==='win32'?'python':'python3');
const token='preflight-recovery-offline-token';
const parsed={ok:true,items:['offline','recovery']};

for(const repairOwnerKind of ['same-owner','resume-owner']) test(`chat-only preflight rejection survives native compaction and ${repairOwnerKind} reopening, then repairs and executes locally once`, {timeout:180000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'preflight-recovery-'));
  const files=new LocalFileStore(join(dir,'files'));
  const app=await createApp({databasePath:join(dir,'db'),fileStore:files,workerEnabled:false,internalToken:token});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  const call=async(method,url,payload)=>{
    const response=await app.inject({method,url,...(payload?{payload}:{}),headers:{'x-internal-token':token}});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  const task=await call('POST','/api/tasks',{requirement:'Parse the supplied JSON and preserve the source attachment.'});
  const path=`/api/tasks/${task.id}`;
  const owner=(await call('POST',path+'/chat',{message:'Parse the supplied JSON and preserve the source attachment.',locale:'en'})).run;
  assert(await app.store.claimRun(owner.id));
  // A source without a declared version is deliberately different from canvas display V1.
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmS8AAAAASUVORK5CYII=','base64');
  await files.save('offline-source',png);
  await app.store.insertAsset({id:'offline-source',taskId:task.id,kind:'source',filename:'offline.png',mimeType:'image/png',url:'/api/assets/offline-source/file',metadata:{storage:files.location('offline-source',png)},createdAt:new Date().toISOString()});
  const current=await app.store.getTask(task.id);
  await call('PATCH',path+'/graph',{expectedRevision:current.revision,operations:[
    {type:'add_node',node:{id:'source',type:'input',position:{x:0,y:0},data:{label:'Source JSON',inputsValues:{text:{type:'constant',content:JSON.stringify(parsed)},files:{type:'constant',content:[]}}}}},
    {type:'add_node',node:{id:'parse',type:'tool.json.parse',position:{x:400,y:0},data:{label:'Parsed JSON',inputsValues:{text:{type:'ref',content:['source','text']}}}}},
    {type:'set_edges',edges:[{sourceNodeID:'source',targetNodeID:'parse'}]},
  ]});
  await call('POST',`/internal/tasks/${task.id}/goal`,{parentRunId:owner.id,plan:[{id:'parse-json',title:'Parse JSON and retain its source',nodeIds:['source','parse'],runIds:[],status:'planned'}]});
  await app.listen({host:'127.0.0.1',port:0});
  const address=app.server.address();
  const checkpoint=join(dir,'checkpoint.sqlite');
  const drive=async(mode,runId,payloadPath='')=>{
    const output=await new Promise((accept,reject)=>{
      const child=spawn(python,['-u',join(repo,'tests/integration/preflight_recovery_driver.py'),mode,`http://127.0.0.1:${address.port}`,task.id,runId,checkpoint,payloadPath,owner.id],{
        cwd:join(repo,'agent'),windowsHide:true,
        env:{...process.env,PYTHONPATH:join(repo,'agent'),PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1',LANGSMITH_TRACING:'false',LANGCHAIN_TRACING_V2:'false'},
        stdio:['ignore','pipe','pipe'],
      });
      let stdout='',stderr='';
      child.stdout.on('data',x=>{stdout+=x.toString();});child.stderr.on('data',x=>{stderr+=x.toString();});
      child.on('error',reject);
      child.on('close',code=>code===0?accept(stdout):reject(new Error(`offline preflight ${mode} exited ${code}: ${stderr.slice(-7000)}\n${stdout.slice(-2500)}`)));
      t.after(()=>{if(child.exitCode===null)child.kill();});
    });
    assert.match(String(output),new RegExp(`PREFLIGHT_RECOVERY_${mode.toUpperCase()}_OK`));
  };

  await drive('reject',owner.id);
  const rejected=await app.store.projectSnapshot(task.id);
  assert.equal(rejected.runs.filter(run=>run.operation==='execute').length,0);
  assert.equal(rejected.nodeRuns.length,0);
  const open=await app.store.activityDetail(task.id,'goal:'+owner.goalId);
  const originalIssue=activity=>activity.issues.find(issue=>issue.id===`tool:${owner.id}:wrong-version`);
  const problem=originalIssue(open);
  assert.equal(problem.code,'ASSET_REFERENCE_VERSION_UNDECLARED');
  assert.equal(problem.submission,'not_sent');assert.equal(problem.state,'open');
  assert.deepEqual((await app.store.getTask(task.id)).graph.nodes.find(node=>node.id==='source').data.inputsValues.files.content,[]);

  let repairOwner=owner;
  if(repairOwnerKind==='resume-owner'){
    await app.store.finishRun(owner.id,'succeeded');
    const stamp=new Date().toISOString();
    // Persist a real automatic-continuation-shaped run; no user/provider task is invoked.
    const continuation={id:randomUUID(),taskId:task.id,operation:'resume',status:'queued',goalId:owner.goalId,
      parentRunId:owner.id,resumeEventIds:[],inputRevision:(await app.store.getTask(task.id)).revision,locale:'en',createdAt:stamp,updatedAt:stamp};
    await app.store.createRun(continuation);
    assert(await app.store.claimRun(continuation.id));
    repairOwner=await app.store.getRun(continuation.id);
  }
  // A second OS process must repair after all original tool messages were compacted away.
  await drive('repair',repairOwner.id);
  const repaired=await app.store.projectSnapshot(task.id);
  const executions=repaired.runs.filter(run=>run.operation==='execute');
  assert.equal(executions.length,1,'repair must submit exactly one execution');
  const execution=executions[0];assert.equal(execution.status,'queued');
  assert.equal(execution.parentRunId,repairOwner.id);assert.equal(execution.planStepId,'parse-json');
  assert.equal(repaired.nodeRuns.length,0,'queued receipt is not execution success');
  assert.deepEqual(repaired.task.graph.nodes.find(node=>node.id==='source').data.inputsValues.files.content,[{assetId:'offline-source',mimeType:'image/png'}]);
  const activity=await app.store.activityDetail(task.id,'goal:'+owner.goalId);
  assert.equal(originalIssue(activity).state,'resolved');
  const events=(await call('GET',path+'/conversation-events')).events;
  const corrected=events.find(event=>event.toolCallId==='correct-reference'&&event.type==='tool.completed');
  assert.equal(corrected.runId,repairOwner.id);
  assert(corrected.commandId,'resolution must be backed by an API command receipt');
  if(repairOwnerKind==='same-owner'){
    assert.deepEqual(corrected.resolvesToolCallIds,['wrong-version']);
  }else{
    assert.deepEqual(corrected.resolvesToolCalls,[{runId:owner.id,toolCallId:'wrong-version'}]);
    assert(!corrected.resolvesToolCallIds?.includes('wrong-version'),'a parent call must be identified by its run');
  }
  assert.equal(corrected.resolutionScope,events.find(event=>event.runId===owner.id&&event.toolCallId==='wrong-version'&&event.type==='tool.failed').problem.scope);
  assert.equal(events.filter(event=>event.toolName==='run_nodes'&&event.type==='tool.completed').length,1);
  assert.equal((await app.store.workspace(task.id)).goal.status,'waiting_run');
  await app.store.finishRun(repairOwner.id,'succeeded');

  assert(await app.store.claimRun(execution.id));
  const payload=await app.store.getSnapshot(execution.id);
  payload.run=await app.store.getRun(execution.id);
  const payloadPath=join(dir,'execute.json');await writeFile(payloadPath,JSON.stringify(payload));
  await drive('execute',execution.id,payloadPath);
  const executed=await app.store.projectSnapshot(task.id);
  assert.equal((await app.store.getRun(execution.id)).status,'succeeded');
  assert.deepEqual(executed.nodeRuns.find(row=>row.nodeId==='parse').outputs,{data:parsed});
  assert(executed.nodeRuns.every(row=>row.status==='succeeded'));
  assert.equal(executed.assets.length,1,'local JSON execution creates no image or paid output');
  const resume=await app.store.nextQueued('chat');
  assert.equal(resume.operation,'resume');assert.equal(resume.goalId,owner.goalId);
  assert(await app.store.claimRun(resume.id));
  await drive('resume',resume.id);
  await app.store.finishRun(resume.id,'succeeded');
  const final=await app.store.projectSnapshot(task.id);
  assert.equal(final.runs.filter(run=>run.operation==='execute').length,1);
  assert.deepEqual(final.assets.map(asset=>asset.id),['offline-source']);
  const workspace=await app.store.workspace(task.id);
  assert.equal(workspace.goal.status,'completed');
  assert.equal(workspace.goal.plan[0].status,'succeeded');
  const closed=await app.store.activityDetail(task.id,'goal:'+owner.goalId);
  assert.equal(closed.status,'succeeded');
  assert.equal(closed.unresolvedSubmission,false);
  assert.equal(originalIssue(closed).state,'resolved');
});
