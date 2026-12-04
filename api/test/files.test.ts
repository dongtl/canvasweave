import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {LocalFileStore} from '../src/files.js';

test('local locators protect and retain legacy local files',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'media-files-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const files=new LocalFileStore(directory);
  await files.initialize();
  const content=Buffer.from('original picture');
  await files.save('earlier',content);
  assert.deepEqual(await files.read('earlier'),content);
  const location=files.location('earlier',content);
  assert.deepEqual(await files.read('earlier',location),content);
  await assert.rejects(files.remove('earlier',{...location,backend:'oss'}),/本地文件位置/);
  await assert.rejects(files.read('earlier',{...location,key:'another'}),/本地文件位置/);
  assert.deepEqual(await files.read('earlier'),content);
});

test('uploaded file and local locator survive API restart',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'media-local-api-'));
  const storagePath=join(directory,'files');
  const config={databasePath:join(directory,'db.sqlite'),storagePath,workerEnabled:false,internalToken:'local-test'};
  let app=await createApp(config);
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'保存原图'}})).json();
  const boundary='project-upload';
  const payload=Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-local-fixture\r\n--${boundary}--\r\n`);
  const response=await app.inject({method:'POST',url:`/api/tasks/${task.id}/uploads`,headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload});
  assert.equal(response.statusCode,200,response.body);
  const asset=response.json().assets[0];
  assert.equal(asset.metadata.storage.backend,'local');
  assert.equal(asset.metadata.storage.key,asset.id);
  assert.equal(await readFile(join(storagePath,asset.id),'utf8'),'%PDF-local-fixture');
  await app.close();app=await createApp(config);
  const saved=(await app.inject({method:'GET',url:`/api/tasks/${task.id}`})).json().assets[0];
  assert.deepEqual(saved.metadata.storage,asset.metadata.storage);
  const download=await app.inject({method:'GET',url:asset.url});assert.equal(download.statusCode,200);assert.equal(download.body,'%PDF-local-fixture');
  assert.deepEqual(await readdir(storagePath),[asset.id]);
});

test('missing asset files and storage infrastructure errors keep different HTTP status',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'media-storage-failure-'));
  const files=new LocalFileStore(join(directory,'files'));
  let errorCode='ENOENT';
  files.read=async()=>{throw Object.assign(new Error('injected storage failure'),{code:errorCode});};
  const app=await createApp({databasePath:join(directory,'db.sqlite'),storagePath:join(directory,'files'),fileStore:files,workerEnabled:false});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'保存原图'}})).json();
  const boundary='storage-upload';
  const payload=Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-local-fixture\r\n--${boundary}--\r\n`);
  const upload=await app.inject({method:'POST',url:`/api/tasks/${task.id}/uploads`,headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload});
  assert.equal(upload.statusCode,200,upload.body);
  const url=upload.json().assets[0].url;
  const missing=await app.inject({method:'GET',url});
  assert.equal(missing.statusCode,404);
  assert.equal(missing.json().error.code,'ASSET_NOT_FOUND');
  errorCode='EACCES';
  const failed=await app.inject({method:'GET',url});
  assert.equal(failed.statusCode,500,failed.body);
  assert.equal(failed.json().error.code,'INTERNAL_ERROR');
});
