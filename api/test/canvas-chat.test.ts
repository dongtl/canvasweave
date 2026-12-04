import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,slot} from './helpers/canvas.js';

const second=JSON.stringify(['src','images',1]);
test('chat admits ordered positions of a shared file, keeps history and fingerprints the exact target',async t=>{
  const {app,call}=await canvasFixture(t);
  await call('POST','/canvas-images/'+encodeURIComponent(second)+'/select',{requestId:'switch',expectedRevision:0,assetId:'one',expectedCurrentAssetId:'two'});
  const file={assetId:'one',version:7}, text='只改选中的那张';
  const payload={message:text,requestId:'first',nodeIds:['src'],contextRefs:[file],canvasContext:[{contentId:slot,...file}]};
  const submitted=await call('POST','/chat',payload);
  const expected=[{contentId:slot,...file,mimeType:'image/png'}];
  assert.deepEqual(submitted.run.canvasContext,expected);
  assert.equal(submitted.run.message,text);
  assert.deepEqual((await app.store.getSnapshot(submitted.run.id))!.run.canvasContext,expected);
  assert.deepEqual((await app.store.getTask('project'))!.messages.at(-1)?.canvasContext,expected);
  assert.equal((await call('POST','/chat',payload)).run.id,submitted.run.id);
  await call('POST','/chat',{...payload,canvasContext:[{contentId:second,...file}]},409);
  const ordered=[{contentId:second,...file},{contentId:slot,...file}];
  const multi=await call('POST','/chat',{...payload,requestId:'multi',canvasContext:ordered});
  assert.deepEqual(multi.run.canvasContext,ordered.map(ref=>({...ref,mimeType:'image/png'})));
  const historic={assetId:'two',version:8};
  const old=await call('POST','/chat',{...payload,requestId:'history',contextRefs:[historic],canvasContext:[{contentId:second,...historic}]});
  assert.equal(old.run.canvasContext[0].version,8);
  assert.equal((await call('POST','/chat',{message:'legacy'})).run.canvasContext,undefined);
});
test('invalid, foreign, unselected or mismatched positions fail before admitting any chat',async t=>{
  const {app}=await canvasFixture(t);
  const project=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'另一项目'}})).json();
  const file={assetId:'one',version:7}, ref={contentId:slot,...file};
  const base={message:'保留原文',nodeIds:['src'],contextRefs:[file],canvasContext:[ref]};
  const reject=async(payload:unknown,projectId='project')=>{
    const before=await app.store.getTask(projectId),runs=await app.store.listRuns(projectId);
    const result=await app.inject({method:'POST',url:'/api/tasks/'+projectId+'/chat',payload:payload as any});
    assert.ok(result.statusCode>=400,result.body);
    assert.deepEqual((await app.store.getTask(projectId))!.messages,before!.messages);
    assert.equal((await app.store.listRuns(projectId)).length,runs.length);
  };
  await reject({...base,canvasContext:[{...ref,contentId:'missing'}]});
  await reject({...base,canvasContext:[{...ref,contentId:second}]});
  await reject({...base,canvasContext:[{...ref,version:1}]});
  await reject({...base,canvasContext:[{contentId:slot,assetId:'one'}]});
  await reject({...base,canvasContext:[ref,ref]});
  await reject({...base,canvasContext:[{...ref,contentId:[]} ]});
  await reject({...base,nodeIds:['grid']});
  await reject({...base,contextRefs:[]});
  await reject({...base,canvasContext:Array(101).fill(ref)});
  await reject(base,project.id);
});
