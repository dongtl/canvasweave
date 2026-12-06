import test from 'node:test';
import assert from 'node:assert/strict';
import {applyOperations} from '../src/domain.js';
import {canvasFixture} from './helpers/canvas.js';

test('model goal views project the execution evidence of a stored planned step',async t=>{
  const {app,call,record}=await canvasFixture(t);
  const chat=await app.store.admitChat('project',{message:'Finish the document output',requestId:'goal'});
  await app.store.createRun({id:'document-output',taskId:'project',operation:'execute',status:'queued',nodeId:'final',scope:'node',
    inputRevision:1,createdAt:'2026-02-01',updatedAt:'2026-02-01'});
  await app.store.claimRun('document-output');
  await record('document-output','final','output',{value:'source'},{value:'finished document'});
  await app.store.finishRun('document-output','succeeded');
  // A stored plan can predate the run linkage. Reading it must not rewrite history.
  const storedStep={id:'legacy-output',title:'Finish output',nodeIds:['final'],status:'planned',required:true};
  await app.store.workspaceEdit('project',async w=>{w.goal!.plan=[storedStep,'Proofread'];});

  const scope='nodeIds='+encodeURIComponent(JSON.stringify(['final']));
  const readViews=async()=>{
    const endpoints=['/workspace','/canvas-context','/canvas-context?includeDetails=true',`/canvas-context?${scope}`,`/canvas-context?includeDetails=true&${scope}`];
    return Promise.all(endpoints.map(async path=>{
      const response=await app.inject({method:'GET',url:'/internal/tasks/project'+path,headers:{'x-internal-token':'canvas-test-token'}});
      assert.equal(response.statusCode,200,response.body);
      const body=response.json();
      return body.goal??body.control.goal;
    }));
  };
  for(const view of await readViews()) {
    assert.equal(view.plan[0].status,'succeeded');
    assert.deepEqual(view.plan[0].runIds,['document-output']);
  }
  const activity=await call('GET','/activities/goal:'+chat.run.goalId);
  assert.equal(activity.stages.find((step:any)=>step.id==='legacy-output')?.status,'succeeded');

  await app.store.updateTask('project',1,task=>applyOperations(task,[
    {type:'bind_input',id:'final',inputName:'value',value:{type:'constant',content:'manual update'}}
  ]));
  for(const view of await readViews()) assert.equal(view.plan[0].status,'needs_adjustment');
  await app.store.workspaceEdit('project',async w=>{assert.deepEqual(w.goal!.plan,[storedStep,'Proofread']);});
});

test('grouped required outputs retain each attempt across reads, retries and completion',async t=>{
  const {app,record,call}=await canvasFixture(t);
  await app.store.updateTask('project',0,task=>applyOperations(task,[
    {type:'bind_input',id:'final',inputName:'value',value:{type:'constant',content:'first'}},
    {type:'bind_input',id:'other',inputName:'value',value:{type:'constant',content:'second'}},
    {type:'remove_node',id:'grid'},{type:'remove_node',id:'src'}
  ]));
  const {run:chat}=await app.store.admitChat('project',{message:'Finish both outputs',requestId:'grouped'});
  assert(await app.store.claimRun(chat.id));
  await app.store.updateGoal('project',{parentRunId:chat.id,plan:[{id:'both',title:'Both outputs',nodeIds:['final','other']}]});
  async function execute(id:string,nodeId:string,status:'succeeded'|'failed') {
    const stamp=new Date().toISOString();
    await app.store.createRun({id,nodeId,taskId:'project',operation:'execute',scope:'node',status:'queued',inputRevision:1,createdAt:stamp,updatedAt:stamp});
    assert(await app.store.claimRun(id));
    await record(id,nodeId,'output',{},status==='succeeded'?{value:'document'}:{},status);
    await app.store.finishRun(id,status);
  }
  async function checkViews(expected:string) {
    for(const path of ['workspace','canvas-context','canvas-context?includeDetails=true','canvas-context?nodeIds=%5B%22other%22%5D']){
      const response=await app.inject({method:'GET',url:'/internal/tasks/project/'+path,headers:{'x-internal-token':'canvas-test-token'}});
      assert.equal(response.statusCode,200,response.body);
      const body=response.json();
      assert.equal((body.goal??body.control.goal).plan[0].status,expected,path);
    }
    const activity=await call('GET','/activities/goal:'+chat.goalId);
    assert.equal(activity.stages.find((step:any)=>step.id==='both').status,expected);
  }
  async function claimFollowup(){
    const run=await app.store.nextQueued('chat');assert(run);assert(await app.store.claimRun(run.id));return run;
  }
  await execute('first-a','final','failed');
  await execute('first-b','other','succeeded');
  await app.store.finishRun(chat.id,'succeeded');
  const followup=await claimFollowup();
  await checkViews('failed');
  await assert.rejects(app.store.updateGoal('project',{parentRunId:followup.id,status:'completed'}),{code:'GOAL_NOT_READY'});
  await execute('retry-a','final','succeeded');
  await app.store.finishRun(followup.id,'succeeded');
  const coordinator=await claimFollowup();
  await checkViews('succeeded');
  const closed=await app.store.updateGoal('project',{parentRunId:coordinator.id,status:'completed'});
  assert.equal(closed.status,'completed');
});
