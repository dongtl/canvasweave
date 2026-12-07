import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {LocalFileStore} from '../src/files.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmS8AAAAASUVORK5CYII=','base64');
const boundary='upload-boundary-regression';
function body(complete=true,field='files'){return Buffer.concat([
  Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="sample.png"\r\nContent-Type: image/png\r\n\r\n`),
  png,Buffer.from(complete?`\r\n--${boundary}--\r\n`:'\r\n'),
]);}
async function fixture(t:test.TestContext,failingStorage=false){
  const dir=await mkdtemp(join(tmpdir(),'upload-boundary-'));
  const storage=join(dir,'files');
  const files=new LocalFileStore(storage);
  const diagnostics:Array<{message?:string;code?:string}>=[];
  if(failingStorage)files.save=async()=>{throw Object.assign(new Error('Synthetic disk failure'),{code:'ERR_STREAM_PREMATURE_CLOSE'});};
  const app=await createApp({databasePath:join(dir,'db'),fileStore:files,workerEnabled:false,internalToken:'upload-test',
    logger:{debug(){},info(){},warn(){},error(_event,_message,fields){
      const error=fields?.error as {message?:string;code?:string}|undefined;
      diagnostics.push({message:error?.message,code:error?.code});
    },async close(){}},
  });
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Synthetic upload stability'}})).json();
  return{app,storage,task,diagnostics,url:`/api/tasks/${task.id}/uploads`};
}

test('parser-rejected truncated multipart is a client error and preserves saved uploads',async t=>{
  const f=await fixture(t);
  const headers={'content-type':`multipart/form-data; boundary=${boundary}`,'accept-language':'en'};
  const first=await f.app.inject({method:'POST',url:f.url,headers,payload:body()});
  assert.equal(first.statusCode,200,first.body);
  const before=await f.app.store.projectSnapshot(f.task.id);
  const savedFiles=await readdir(f.storage);
  const response=await f.app.inject({method:'POST',url:f.url,headers,payload:body(false)});
  assert.equal(response.statusCode,400,response.body+JSON.stringify(f.diagnostics));
  assert.equal(response.json().error.code,'INVALID_MULTIPART');
  assert.match(response.json().error.message,/incomplete|malformed/i);
  const after=await f.app.store.projectSnapshot(f.task.id);
  assert.equal(after.task.revision,before.task.revision);
  assert.deepEqual(after.task.graph,before.task.graph);
  assert.deepEqual(after.assets,before.assets);
  assert.deepEqual(after.runs,before.runs);
  assert.deepEqual(await readdir(f.storage),savedFiles);
});

test('a missing multipart boundary is a specific client error',async t=>{
  const f=await fixture(t);
  const response=await f.app.inject({method:'POST',url:f.url,headers:{'content-type':'multipart/form-data','accept-language':'zh-CN'},payload:body()});
  assert.equal(response.statusCode,400,response.body);
  assert.equal(response.json().error.code,'INVALID_MULTIPART');
  assert.match(response.json().error.message,/上传/);
  assert.equal((await f.app.store.getTask(f.task.id))?.revision,0);
  assert.deepEqual(await f.app.store.listAssets(f.task.id),[]);
});

test('a genuine storage failure during multipart upload remains a server failure',async t=>{
  const f=await fixture(t,true);
  const response=await f.app.inject({method:'POST',url:f.url,headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:body()});
  assert.equal(response.statusCode,500,response.body);
  assert.equal(response.json().error.code,'INTERNAL_ERROR');
  assert.equal((await f.app.store.getTask(f.task.id))?.revision,0);
  assert.deepEqual(await f.app.store.listAssets(f.task.id),[]);
});

test('internal result upload uses the same parser boundary without creating an asset',async t=>{
  const f=await fixture(t);
  const response=await f.app.inject({method:'POST',url:`/internal/tasks/${f.task.id}/assets`,
    headers:{'content-type':`multipart/form-data; boundary=${boundary}`,'x-internal-token':'upload-test'},payload:body(false,'file')});
  assert.equal(response.statusCode,400,response.body);
  assert.equal(response.json().error.code,'INVALID_MULTIPART');
  assert.equal((await f.app.store.getTask(f.task.id))?.revision,0);
  assert.deepEqual(await f.app.store.listAssets(f.task.id),[]);
});
