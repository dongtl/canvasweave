import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';

test('history API exposes the saved edit and original revision after reopening',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'media-history-api-'));
  const config={databasePath:join(directory,'db.sqlite'),storagePath:join(directory,'files'),workerEnabled:false};
  let app=await createApp(config);
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'保留产品颜色'}})).json();
  const node={id:'image-1',type:'image',position:{x:10,y:20},data:{label:'产品图',prompt:'保留红色包装'}};
  assert.equal((await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node}]}})).statusCode,200);
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'generate',nodeId:node.id}})).json();
  await app.close();app=await createApp(config);
  const history=await app.inject({method:'GET',url:`/api/tasks/${task.id}/history`});
  assert.equal(history.statusCode,200,history.body);
  assert.deepEqual(history.json().revisions.map((v:any)=>v.revision).sort(),[0,1]);
  const original=await app.inject({method:'GET',url:`/api/tasks/${task.id}/history/0`});
  assert.equal(original.statusCode,200);assert.equal(original.json().task.graph.nodes.length,0);
  const changed=await app.inject({method:'GET',url:`/api/tasks/${task.id}/history/1`});
  assert.equal(changed.json().task.graph.nodes[0].data.prompt,'保留红色包装');
  const events=await app.inject({method:'GET',url:`/api/runs/${run.id}/events`});
  assert.equal(events.statusCode,200,events.body);assert.equal(events.json().events[0].status,'queued');
  assert.equal((await app.inject({method:'GET',url:'/api/tasks/missing/history'})).statusCode,404);
  assert.equal((await app.inject({method:'GET',url:`/api/tasks/${task.id}/history/-1`})).statusCode,400);
});
