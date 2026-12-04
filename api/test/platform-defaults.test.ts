import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createApp} from '../src/app.js';

async function fixture(t:test.TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'media-platform-defaults-'));
  const app=await createApp({databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false});
  t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const create=async(payload:unknown,language?:string)=>{
    const response=await app.inject({method:'POST',url:'/api/tasks',payload,headers:language?{'accept-language':language}:{}});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  const upload=async(taskId:string,language?:string)=>{
    const boundary='platform-defaults';
    const payload=Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="user-material.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 fixture\r\n--${boundary}--\r\n`);
    const response=await app.inject({method:'POST',url:`/api/tasks/${taskId}/uploads`,payload,
      headers:{'content-type':`multipart/form-data; boundary=${boundary}`,...(language?{'accept-language':language}:{})}});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  return {app,create,upload};
}

test('English uploads localize only newly created platform step names',async t=>{
  const {app,create,upload}=await fixture(t);
  const task=await create({title:'上传资料',requirement:'中文用户要求'},'en');
  const existing={id:'user-step',type:'input',definitionVersion:1,position:{x:0,y:0},data:{label:'资料解析'}};
  const edit=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node:existing}]}});
  assert.equal(edit.statusCode,200,edit.body);
  const english=await upload(task.id,'en-GB');
  const created=english.task.graph.nodes.filter((step:any)=>step.id!=='user-step');
  assert.deepEqual(created.map((step:any)=>[step.type,step.data.label]),[['input','Uploaded assets'],['document.extract','Extract source content']]);
  assert.equal(english.task.graph.nodes.find((step:any)=>step.id==='user-step').data.label,'资料解析');
  assert.equal(english.task.title,'上传资料');assert.equal(english.task.requirement,'中文用户要求');
  assert.equal(english.assets[0].filename,'user-material.pdf');
  const chinese=await upload(task.id,'zh-CN');
  assert.deepEqual(chinese.task.graph.nodes.slice(-2).map((step:any)=>step.data.label),['上传资料','资料解析']);
  for(const step of created)assert.deepEqual(chinese.task.graph.nodes.find((value:any)=>value.id===step.id),step);
  const read=await app.inject({url:`/api/tasks/${task.id}`,headers:{'accept-language':'zh-CN'}});
  assert.deepEqual(read.json().task.graph,chinese.task.graph,'Reading in another language does not rewrite saved graph labels');
});

test('uploads without a language header retain existing Chinese defaults',async t=>{
  const {create,upload}=await fixture(t);
  const task=await create({requirement:'Legacy task'});
  const result=await upload(task.id);
  assert.deepEqual(result.task.graph.nodes.map((step:any)=>[step.type,step.data.label]),[['input','上传资料'],['document.extract','资料解析']]);
});

test('English requests preserve user-authored titles and requirement-derived titles exactly',async t=>{
  const {app,create}=await fixture(t);
  const titled=await create({title:'未命名任务',requirement:'保留原文'},'en');
  assert.equal(titled.title,'未命名任务');
  const source='用户提供的中文要求'.repeat(10);
  const derived=await create({requirement:source},'en');
  assert.equal(derived.title,source.slice(0,60));assert.equal(derived.requirement,source);
  const stored=await app.store.getTask(derived.id);
  assert.equal(stored!.title,source.slice(0,60));assert.equal(stored!.requirement,source);
});
