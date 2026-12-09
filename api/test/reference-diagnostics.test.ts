import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {ApiError,validateAssetValues} from '../src/domain.js';
import type {Asset} from '../src/contracts.js';

const asset=(id:string,version?:number,mimeType='image/png'):Asset=>({id,taskId:'project',kind:'source',filename:'source.png',mimeType,version,url:'',metadata:{},createdAt:'2026-12-08T00:00:00Z'});
test('references distinguish undeclared versions, wrong versions and MIME while missing IDs remain private',()=>{
  const assets=[asset('upload'),asset('versioned',3),asset('document',undefined,'application/pdf')];
  const cases:[unknown,string][]=[
    [{assetId:'upload',version:1},'ASSET_REFERENCE_VERSION_UNDECLARED'],
    [{assetId:'versioned',version:1},'ASSET_REFERENCE_VERSION_MISMATCH'],
    [{assetId:'versioned',version:'3'},'ASSET_REFERENCE_VERSION_MISMATCH'],
    [{assetId:'document',mimeType:'image/png'},'ASSET_REFERENCE_MIME_MISMATCH'],
    [{assetId:'missing',version:1,mimeType:'image/png'},'INVALID_ASSET'],
    [{assetId:'foreign'},'INVALID_ASSET'],
  ];
  for(const [ref,code] of cases)assert.throws(()=>validateAssetValues({nested:[ref]},assets),(error:unknown)=>error instanceof ApiError&&error.status===400&&error.code===code);
  for(const ref of [{assetId:'upload',mimeType:'image/png'},{assetId:'versioned',version:3,mimeType:'image/png'},{assetId:'versioned'}])assert.doesNotThrow(()=>validateAssetValues(ref,assets));
});

test('a mixed invalid reference patch rejects atomically with localized actionable diagnostics',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'reference-diagnostics-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Synthetic reference test'}})).json();
  await app.store.insertAsset({...asset('upload'),taskId:task.id});
  const node=(id:string,content:unknown)=>({id,type:'input',position:{x:0,y:0},data:{label:id,inputsValues:{files:{type:'constant',content}}}});
  const before=await app.store.getTask(task.id);
  const response=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,headers:{'accept-language':'en'},payload:{expectedRevision:0,operations:[
    {type:'add_node',node:node('valid',[{assetId:'upload'}])},
    {type:'add_node',node:node('invalid',[{assetId:'upload',version:1}])},
  ]}});
  assert.equal(response.statusCode,400,response.body);
  assert.equal(response.json().error.code,'ASSET_REFERENCE_VERSION_UNDECLARED');
  assert.match(response.json().error.message,/omit.*version|version.*omit/i);
  assert.deepEqual(await app.store.getTask(task.id),before);
  const chinese=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,headers:{'accept-language':'zh-CN'},payload:{expectedRevision:0,operations:[
    {type:'add_node',node:node('invalid',[{assetId:'upload',version:1}])},
  ]}});
  assert.equal(chinese.statusCode,400,chinese.body);
  assert.match(chinese.json().error.message,/素材.*版本/);
  assert.deepEqual(await app.store.getTask(task.id),before);
  const valid=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node:node('valid',[{assetId:'upload',mimeType:'image/png'}])}]}});
  assert.equal(valid.statusCode,200,valid.body);
  assert.deepEqual((await app.store.getTask(task.id))!.graph.nodes[0].data.inputsValues!.files.content,[{assetId:'upload',mimeType:'image/png'}]);
});
