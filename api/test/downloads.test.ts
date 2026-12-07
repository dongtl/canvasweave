import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request as httpRequest} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {createApp} from '../src/app.js';
import {LocalFileStore,type FileStore} from '../src/files.js';
import {downloadFilename} from '../src/downloads.js';
import type {Asset,NodeRun,Task,WorkflowNode} from '../src/contracts.js';

const stamp='2026-12-07T00:00:00.000Z';
const position=(nodeId:string,index=0)=>JSON.stringify([nodeId,'images',index]);
const ref=(assetId:string,version?:number)=>({assetId,...(version!==undefined?{version}:{})});
const node=(id:string,type:string,extra:Record<string,unknown>={}):WorkflowNode=>({id,type,definitionVersion:1,position:{x:0,y:0},data:{label:id,...extra}});

async function fixture(t:TestContext,options:{count?:number;read?:(id:string,read:()=>Promise<Buffer>)=>Promise<Buffer>}={}) {
 const root=await mkdtemp(join(tmpdir(),'download-api-'));
 const disk=new LocalFileStore(join(root,'files'));await disk.initialize();
 const files:FileStore={save:(id,data)=>disk.save(id,data),remove:(id,location)=>disk.remove(id,location),
  location:(id,data)=>disk.location(id,data),read:(id,location)=>options.read?options.read(id,()=>disk.read(id,location)):disk.read(id,location)};
 const databasePath=join(root,'db');
 const app=await createApp({databasePath,fileStore:files,workerEnabled:false});
 t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
 const nodes=[node('source','input',{config:{assetIds:['source']}}),node('extract','document.extract'),node('gen','image.generate'),
  node('alias','output'),node('doc','export.docx'),node('candidate','image.edit',{canvasRole:'candidate'})];
 const task:Task={id:'project',title:'项目/成果',requirement:'',messages:[],revision:0,createdAt:stamp,updatedAt:stamp,
  graph:{schemaVersion:2,nodes,edges:[]},imageSelections:{[position('gen')]:{baseline:ref('old',1),current:ref('adopted'),selectionRevision:1,
   history:[{id:'old',assetId:'old',assetVersion:1,version:1,origin:'generated',createdAt:stamp},
    {id:'adopted',assetId:'adopted',version:2,origin:'upload',createdAt:stamp}]}}};
 await app.store.createTask(task);
 await app.store.createTask({...task,id:'foreign',imageSelections:undefined});
 async function asset(id:string,kind:Asset['kind'],nodeId?:string,version?:number,mimeType='image/png',filename=id+'.png',taskId='project'){
  const data=Buffer.from('saved bytes '+id);
  await disk.save(id,data);
  await app.store.insertAsset({id,taskId,kind,nodeId,version,mimeType,filename,url:'/api/assets/'+id+'/file',metadata:{storage:disk.location(id,data)},createdAt:stamp});
  return data;
 }
 await asset('source','source');await asset('extracted','extracted','extract');
 await asset('old','generated','gen',1);await asset('adopted','source',undefined,undefined,'image/png','../成品.png');
 await asset('unadopted','generated','candidate',1);await asset('document','export','doc',undefined,'application/vnd.openxmlformats-officedocument.wordprocessingml.document','报告.docx');
 await asset('foreign-file','source',undefined,undefined,'image/png','foreign.png','foreign');
 await app.store.createRun({id:'initial',taskId:task.id,operation:'execute',status:'queued',inputRevision:0,createdAt:stamp,updatedAt:stamp});
 async function record(nodeId:string,outputs:Record<string,unknown>,id='initial-'+nodeId,runId='initial') {
  const execution:NodeRun={id,runId,taskId:'project',nodeId,nodeType:nodes.find(n=>n.id===nodeId)!.type,definitionVersion:1,
   status:'succeeded',inputs:{},outputs,startedAt:stamp,finishedAt:stamp};
  await app.store.upsertNodeRun(execution);
 }
 const images=[ref('old',1)];
 for(let index=1;index<(options.count??1);index++){
  await asset('generated-'+index,'generated','gen',index+1);images.push(ref('generated-'+index,index+1));
 }
 await record('gen',{images,description:'this is prompt text, not an extra file'});
 await record('alias',{images:[ref('old',1)]});await record('extract',{images:[ref('extracted')]});
 await record('candidate',{images:[ref('unadopted',1)]});await record('doc',{file:ref('document')});
 // An alias of an adopted position also resolves to the same immutable file.
 await app.store.updateTask('project',0,current=>({...current,revision:current.revision+1,imageSelections:{...current.imageSelections,
  [position('alias')]:{...current.imageSelections![position('gen')]}}}));
 const request=(payload:unknown,headers:Record<string,string>={})=>app.inject({method:'POST',url:'/api/tasks/project/downloads',payload,headers});
 const database=()=>{
  const db=new DatabaseSync(databasePath,{readOnly:true});
  try{return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'media_workflow_%' ORDER BY name").all().map(row=>
   [row.name,db.prepare(`SELECT * FROM "${row.name}" ORDER BY rowid`).all()]);}finally{db.close();}
 };
 return {app,request,disk,files,asset,record,database,root};
}

async function entries(response:Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['request']>>) {
 assert.equal(response.statusCode,200,response.body);
 assert.match(response.headers['content-type']!,/^application\/zip/);
 const {unzipSync}=await import('fflate');
 return Object.entries(unzipSync(response.rawPayload)).map(([name,data])=>({name,bytes:Buffer.from(data).toString()}));
}

test('all downloads current adopted results and actual files once without business writes or an Agent',async t=>{
 const f=await fixture(t);const before=f.database();
 const response=await f.request({scope:'all'});
 assert.deepEqual(await entries(response),[
  {name:'成品.png',bytes:'saved bytes adopted'},
  {name:'报告.docx',bytes:'saved bytes document'},
 ]);
 assert.match(response.headers['content-disposition']!,/filename\*=UTF-8''/);
 assert.deepEqual(f.database(),before);
});

test('selected preserves order and distinct positions using one file, and accepts explicit source selections',async t=>{
 const f=await fixture(t);const before=f.database();
 const response=await f.request({scope:'selected',items:[
  {...ref('adopted'),contentId:position('alias')},{...ref('adopted'),contentId:position('gen')},ref('source'),
 ]});
 assert.deepEqual(await entries(response),[
  {name:'成品.png',bytes:'saved bytes adopted'}, {name:'成品 (2).png',bytes:'saved bytes adopted'},
  {name:'source.png',bytes:'saved bytes source'},
 ]);
 assert.deepEqual(f.database(),before);
});

test('stale positions, forged versions, foreign assets and invalid or empty scopes reject atomically',async t=>{
 const f=await fixture(t);const before=f.database();
 const cases:Array<[unknown,number,string]>=[
  [{scope:'selected',items:[{...ref('old',1),contentId:position('gen')}]},409,'DOWNLOAD_SELECTION_CHANGED'],
  [{scope:'selected',items:[{...ref('adopted',2),contentId:position('gen')}]},409,'DOWNLOAD_SELECTION_CHANGED'],
  [{scope:'selected',items:[{...ref('adopted'),contentId:position('gone')}]},409,'DOWNLOAD_SELECTION_CHANGED'],
  [{scope:'selected',items:[ref('old',9)]},409,'DOWNLOAD_SELECTION_CHANGED'],
  [{scope:'selected',items:[ref('foreign-file')]},400,'INVALID_DOWNLOAD_SELECTION'],
  [{scope:'selected',items:[]},400,'DOWNLOAD_EMPTY'],
  [{scope:'other'},400,'INVALID_DOWNLOAD_REQUEST'],
  [{scope:'all',items:[ref('source')]},400,'INVALID_DOWNLOAD_REQUEST'],
  [{scope:'selected',items:[{assetId:'source',version:-1}]},400,'INVALID_DOWNLOAD_REQUEST'],
 ];
 for(const [payload,status,code] of cases){const response=await f.request(payload);assert.equal(response.statusCode,status,response.body);assert.equal(response.json().error.code,code);}
 assert.deepEqual(f.database(),before);
});

test('one missing file prevents the whole archive and returns localized guidance before archive headers',async t=>{
 const f=await fixture(t);await f.disk.remove('document');const before=f.database();
 for(const language of ['zh-CN','en']){
  const response=await f.request({scope:'all'},{'accept-language':language});
  assert.equal(response.statusCode,409,response.body);assert.equal(response.json().error.code,'DOWNLOAD_FILE_UNAVAILABLE');
  assert.equal(response.headers['content-disposition'],undefined);
  assert.match(response.json().error.message,language==='en'?/file.*unavailable/i:/文件/);
 }
 assert.deepEqual(f.database(),before);
});

test('all download admits more than 64 results without silent truncation',async t=>{
 const f=await fixture(t,{count:65});const archive=await entries(await f.request({scope:'all'}));
 assert.equal(archive.length,66);assert.deepEqual(archive.at(64),{name:'generated-64.png',bytes:'saved bytes generated-64'});
 assert.deepEqual(archive.at(65),{name:'报告.docx',bytes:'saved bytes document'});
});

test('download reads one captured snapshot and releases each file before reading the next',async t=>{
 let active=0,maximum=0;let changed=false;
 const f=await fixture(t,{read:async(id,read)=>{
  active++;maximum=Math.max(maximum,active);
  try{
   if(id==='adopted'&&!changed){changed=true;
    const current=(await f.app.store.getTask('project'))!;
    await f.app.store.updateTask('project',current.revision,task=>({...task,revision:task.revision+1,imageSelections:{...task.imageSelections,
     [position('gen')]:{...task.imageSelections![position('gen')],current:ref('old',1)}}}));
   }
   return await read();
  }finally{active--;}
 }});
 assert.deepEqual((await entries(await f.request({scope:'all'}))).map(e=>e.bytes),['saved bytes adopted','saved bytes document']);
 assert.equal(maximum,1);assert.equal(changed,true);
});

test('single file keeps exact immutable history bytes and supplies a UTF-8 suggested filename',async t=>{
 const f=await fixture(t);
 const current=await f.app.inject('/api/assets/adopted/file');const history=await f.app.inject('/api/assets/old/file');
 assert.equal(current.rawPayload.toString(),'saved bytes adopted');assert.equal(history.rawPayload.toString(),'saved bytes old');
 assert.match(current.headers['content-disposition']!,/filename\*=UTF-8''%E6%88%90%E5%93%81.png/);
});

test('source-only projects have no implicit results but explicit chosen material downloads',async t=>{
 const f=await fixture(t);
 const current=(await f.app.store.getTask('project'))!;
 await f.app.store.updateTask('project',current.revision,task=>({...task,revision:task.revision+1,
  imageSelections:undefined,graph:{...task.graph,nodes:task.graph.nodes.filter(node=>node.id==='source'||node.id==='extract'),edges:[]}}));
 const before=f.database();const empty=await f.request({scope:'all'});
 assert.equal(empty.statusCode,400,empty.body);assert.equal(empty.json().error.code,'DOWNLOAD_EMPTY');
 assert.deepEqual(await entries(await f.request({scope:'selected',items:[ref('extracted')]})),[{name:'extracted.png',bytes:'saved bytes extracted'}]);
 assert.deepEqual(f.database(),before);
});

test('unsafe names become unique portable UTF-8 leaves while preserving normal extensions',async t=>{
 const f=await fixture(t);
 const long='a'.repeat(159)+'.long-extension';
 for(const [id,name] of [['duplicate','folder\\成品.png'],['reserved','../../CON.png'],['long',long],['blank','../..']])
  await f.asset(id,'source',undefined,undefined,'image/png',name);
 assert.deepEqual((await entries(await f.request({scope:'selected',items:['adopted','duplicate','reserved','long','blank'].map(id=>ref(id))}))).map(entry=>entry.name),
  ['成品.png','成品 (2).png','_CON.png',long,'file']);
});

test('long Unicode archive filenames preserve extensions within portable byte limits',async t=>{
 const f=await fixture(t),filename='图'.repeat(100)+'.png';
 await f.asset('unicode-name','source',undefined,undefined,'image/png',filename);
 const archive=await entries(await f.request({scope:'selected',items:[ref('unicode-name'),ref('unicode-name')]}));
 assert.equal(archive.length,2);assert.notEqual(archive[0].name,archive[1].name);
 for(const entry of archive){
  assert.ok(Buffer.byteLength(entry.name,'utf8')<=220,'long Unicode leaf must fit the portable filename budget');
  assert.ok(entry.name.endsWith('.png'),'the original file extension is preserved');
  assert.ok(!entry.name.includes('\uFFFD'),'truncation never splits a Unicode character');
  assert.equal(entry.bytes,'saved bytes unicode-name');
 }
 assert.ok(archive[1].name.endsWith(' (2).png'));
});

test('long emoji filename normalization preserves complete characters and the file extension',()=>{
 const name=downloadFilename('😀'.repeat(160)+'.png');
 assert.ok(Buffer.byteLength(name,'utf8')<=220,'emoji leaf must fit the portable filename budget');
 assert.ok(name.endsWith('.png'),'normalization retains the image extension');
 assert.match(name,/^(?:😀)+\.png$/u);
});

test('a long project title retains the downloadable ZIP extension in its suggested filename',async t=>{
 const f=await fixture(t),current=(await f.app.store.getTask('project'))!;
 await f.app.store.updateTask('project',current.revision,task=>({...task,revision:task.revision+1,title:'项目'.repeat(80)}));
 const response=await f.request({scope:'all'});await entries(response);
 const encoded=response.headers['content-disposition']!.match(/filename\*=UTF-8''([^;]+)/)![1];
 const name=decodeURIComponent(encoded);
 assert.ok(name.endsWith('.zip'),'the browser must recognize the archive as a ZIP file');
 assert.ok(Buffer.byteLength(name,'utf8')<=220);assert.ok(!name.includes('\uFFFD'));
});

test('the maximum duplicate selection keeps every collision suffix within the filename budget',async t=>{
 const f=await fixture(t);
 await f.asset('unicode-repeat','source',undefined,undefined,'image/png','图'.repeat(100)+'.png');
 const archive=await entries(await f.request({scope:'selected',items:Array.from({length:5000},()=>ref('unicode-repeat'))}));
 assert.equal(archive.length,5000);assert.equal(new Set(archive.map(entry=>entry.name)).size,5000);
 assert.ok(archive.at(-1)!.name.endsWith(' (5000).png'));
 assert.ok(archive.every(entry=>Buffer.byteLength(entry.name,'utf8')<=220),'even the longest duplicate suffix fits');
});

test('overlarge selections report an explicit limit error without reading bytes or truncating',async t=>{
 let reads=0;const f=await fixture(t,{read:async(_id,read)=>{reads++;return read();}});const before=f.database();
 const response=await f.request({scope:'selected',items:Array.from({length:5001},()=>ref('source'))});
 assert.equal(response.statusCode,413,response.body);assert.equal(response.json().error.code,'DOWNLOAD_TOO_LARGE');
 assert.equal(reads,0);assert.equal(response.headers['content-disposition'],undefined);assert.deepEqual(f.database(),before);
});

const downloadDirectories=async()=>new Set((await readdir(tmpdir())).filter(name=>name.startsWith('canvasweave-download-')));
async function waitForCleanup(names:string[]){
 for(let index=0;index<100;index++){
  const present=await downloadDirectories();if(names.every(name=>!present.has(name)))return;
  await delay(25);
 }
 assert.fail('temporary download archives were not cleaned up');
}

test('temporary archives are removed after completion and after a later file fails',async t=>{
 const before=await downloadDirectories();const observed=new Set<string>();
 const f=await fixture(t,{read:async(_id,read)=>{
  for(const name of await downloadDirectories())if(!before.has(name))observed.add(name);
  return read();
 }});
 await entries(await f.request({scope:'all'}));assert.ok(observed.size>0);await waitForCleanup([...observed]);observed.clear();
 await f.disk.remove('document');const response=await f.request({scope:'all'});assert.equal(response.statusCode,409,response.body);
 assert.ok(observed.size>0);await waitForCleanup([...observed]);
});

test('disconnect during packaging cleans its archive and stops before reading another file',async t=>{
 const before=await downloadDirectories();let release!:()=>void,started!:()=>void;
 const entered=new Promise<void>(resolve=>{started=resolve;});const held=new Promise<void>(resolve=>{release=resolve;});
 let reads=0;const observed=new Set<string>();
 const f=await fixture(t,{read:async(_id,read)=>{
  reads++;for(const name of await downloadDirectories())if(!before.has(name))observed.add(name);
  started();await held;return read();
 }});
 const database=f.database();const origin=await f.app.listen({host:'127.0.0.1',port:0});
 const request=httpRequest(origin+'/api/tasks/project/downloads',{method:'POST',headers:{'content-type':'application/json'}},()=>assert.fail('cancelled download returned an archive'));
 request.on('error',()=>{});request.end(JSON.stringify({scope:'all'}));
 await entered;assert.ok(observed.size>0);
 const closed=new Promise<void>(resolve=>request.once('close',resolve));request.destroy();await closed;
 await delay(25);release();await waitForCleanup([...observed]);
 assert.equal(reads,1);assert.deepEqual(f.database(),database);
});
