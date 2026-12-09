import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createApp} from '../src/app.js';
import type {ExecutionFailure} from '../src/contracts.js';

const message='Conversation context recovery reached its limit. Saved work is preserved.';
const failure:ExecutionFailure={schemaVersion:1,code:'CONVERSATION_CONTEXT_EXCEEDED',category:'provider',phase:'execution',submission:'local',recovery:'diagnose',message};

for(const unknownChild of [false,true])test(`known context failure is preserved across HTTP; unknown image child=${unknownChild}`,async t=>{
  let dispatches=0;
  let duringExecution:(()=>Promise<void>)|undefined;
  const server=createServer((req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/ready'){res.end(JSON.stringify({acceptingChat:true,acceptingExecution:true}));return;}
    assert.equal(req.url,'/v1/execute');dispatches++;
    req.resume();req.on('end',()=>{
      Promise.resolve(duringExecution?.()).then(()=>res.end(JSON.stringify({status:'failed',message,failure})))
        .catch(error=>{res.statusCode=500;res.end(JSON.stringify({detail:String(error)}));});
    });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert(address&&typeof address!=='string');
  const dir=await mkdtemp(join(tmpdir(),'conversation-context-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),workerEnabled:false,
    internalToken:'offline-context-token',agentUrl:`http://127.0.0.1:${address.port}`});
  t.after(async()=>{await app.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true,maxRetries:5});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Preserve task state after conversation failure'}})).json();
  const chat=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'Continue with the existing task',locale:'en'}})).json().run;
  let childId:string|undefined;
  if(unknownChild){
    const current=(await app.store.getTask(task.id))!;
    const graph=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:current.revision,operations:[{type:'add_node',node:{id:'art',type:'image.generate',position:{x:0,y:0},data:{label:'Artwork',inputsValues:{prompt:{type:'constant',content:'Existing image request'}}}}}]}});
    assert.equal(graph.statusCode,200,graph.body);
    duringExecution=async()=>{
      const claimed=(await app.store.getRun(chat.id))!;
      const stamp=new Date().toISOString();childId=randomUUID();
      await app.store.createRun({id:childId,taskId:task.id,operation:'execute',scope:'node',nodeId:'art',status:'queued',inputRevision:graph.json().revision,parentRunId:chat.id,goalId:claimed.goalId,locale:'en',createdAt:stamp,updatedAt:stamp});
      assert(await app.store.claimRun(childId));
      await app.store.finishRun(childId,'unknown','Image request outcome must be verified','dispatch_unconfirmed');
    };
  }
  assert.equal(await app.processNextRun(),true);
  const saved=(await app.store.getRun(chat.id))!;
  assert.equal(saved.status,'failed');assert.deepEqual(saved.failure,failure);assert.equal(saved.error,message);
  assert(!saved.dispatchUnconfirmed,'a typed known context failure is not a transport ambiguity');
  const detail=await app.store.activityDetail(task.id,'goal:'+saved.goalId);
  const contextIssue=detail.issues.find(issue=>issue.runId===chat.id&&issue.code===failure.code);
  assert(contextIssue);assert.equal(contextIssue.message,message);assert.equal(contextIssue.submission,'local');
  assert.equal(detail.outputCount,0);assert.equal(detail.unresolvedSubmission,unknownChild,JSON.stringify({runs:detail.runs,issues:detail.issues,child:childId?await app.store.getRun(childId):null,goal:(await app.store.workspace(task.id)).goal}));
  if(unknownChild){
    assert.equal(detail.status,'needs_verification');
    assert.equal((await app.store.getRun(childId!))?.status,'unknown');
    const retry=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:'art'}});
    assert.equal(retry.statusCode,409,retry.body);assert.equal(retry.json().error.code,'EXECUTION_UNCONFIRMED');
  }else{
    assert.notEqual(detail.status,'needs_verification');
    assert(!detail.issues.some(issue=>issue.code==='REQUEST_UNCONFIRMED'));
  }
  if(unknownChild){
    const queued=(await app.store.projectSnapshot(task.id)).runs.filter(run=>run.status==='queued');
    assert(queued.every(run=>run.operation==='resume'),'an unknown image may be verified, never automatically resubmitted');
  }else assert.equal(await app.processNextRun(),false,'known conversation failure must not be automatically replayed');
  assert.equal(dispatches,1);
});
