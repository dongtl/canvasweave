import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';

test('first creation reuses its project receipt and rejects a changed payload for the same request',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'creation-entry-'));
 const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'test',workerEnabled:false});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const payload={requestId:'first-creation-receipt',title:'A project',requirement:'An ordinary user goal'};
 const first=await app.inject({method:'POST',url:'/api/tasks',payload});
 const replay=await app.inject({method:'POST',url:'/api/tasks',payload});
 assert.equal(replay.statusCode,200);assert.equal(replay.json().id,first.json().id);
 assert.equal((await app.inject('/api/tasks')).json().tasks.length,1);
 assert.equal((await app.inject({method:'POST',url:'/api/tasks',payload:{...payload,requirement:'A different goal'}})).statusCode,409);
 const snapshot=(await app.inject('/api/tasks/'+first.json().id)).json();
 assert.equal(snapshot.runs.length,0);
 assert.match(first.json().id,/^[a-z0-9-]+$/);
 assert(!first.json().creationSignature.includes('ordinary user goal'));
 const renamed=await app.inject({method:'PATCH',url:'/api/tasks/'+first.json().id+'/name',payload:{title:'A clearer name',expectedRevision:0}});
 assert.equal(renamed.statusCode,200);assert.equal(renamed.json().title,'A clearer name');
 assert.equal((await app.inject({method:'PATCH',url:'/api/tasks/'+first.json().id+'/name',payload:{title:'Stale overwrite',expectedRevision:0}})).statusCode,409);
 assert.equal((await app.inject({method:'POST',url:'/api/tasks',payload})).json().title,'A clearer name');
});

test('lost upload response replays the same attachment receipt, and deliberate duplicate uploads remain separate',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'creation-upload-'));const options={databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'test',workerEnabled:false};let app=await createApp(options);t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{title:'Replay',requirement:'Materials'}})).json();
 const upload=(key:string,data='PNGDATA')=>app.inject({method:'POST',url:`/api/tasks/${task.id}/uploads`,headers:{'content-type':'multipart/form-data; boundary=replay','x-upload-request-id':key},payload:Buffer.from(`--replay\r\nContent-Disposition: form-data; name="files"; filename="source.png"\r\nContent-Type: image/png\r\n\r\n${data}\r\n--replay--\r\n`)});
 const first=await upload('file-1');assert.equal(first.statusCode,200);await app.close();app=await createApp(options);
 const replay=await upload('file-1');assert.equal(replay.statusCode,200);assert.deepEqual(replay.json().assets,first.json().assets);
 let snapshot=(await app.inject(`/api/tasks/${task.id}`)).json();assert.equal(snapshot.assets.length,1);assert.equal(snapshot.task.graph.nodes.length,2);assert.equal(snapshot.task.revision,1);
 assert.equal((await upload('file-1','CHANGED')).statusCode,409);await upload('file-2');snapshot=(await app.inject(`/api/tasks/${task.id}`)).json();assert.equal(snapshot.assets.length,2);
 assert.equal((await readdir(join(dir,'files'))).length,2);
 const race=await Promise.all([upload('file-race'),upload('file-race')]);assert(race.every(r=>r.statusCode===200));assert.deepEqual(race[0].json().assets,race[1].json().assets);
 assert.equal((await readdir(join(dir,'files'))).length,3);
});
