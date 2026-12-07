// Real Fastify + Vite + browser downloads, with synthetic local assets and a stopped worker.
// Run from api/: node --import tsx --test ../tests/integration/downloads.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer as httpServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm,mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createApp} from '../../api/src/app.ts';
import {LocalFileStore} from '../../api/src/files.ts';
import {createServer} from '../../frontend/node_modules/vite/dist/node/index.js';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const python=process.env.CANVAS_TEST_PYTHON??(process.platform==='win32'?'python':'python3');
const artifacts=join(repo,'api/artifacts/result-downloads-20261207/browser');
const stamp='2026-12-07T01:00:00.000Z';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const key=(node,index=0,port='images')=>JSON.stringify([node,port,index]);
const ref=(assetId,version,mimeType='image/png')=>({assetId,...(version===undefined?{}:{version}),mimeType});
const node=(id,type,x,y,extra={})=>({id,type,definitionVersion:1,position:{x,y},data:{label:id,inputsValues:{},...extra}});

// Valid, distinct PNGs: decoding is checked by the browser before downloading.
function png(red,green,blue){
  const crc=bytes=>{let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;};
  const chunk=(type,data)=>{const name=Buffer.from(type),length=Buffer.alloc(4),checksum=Buffer.alloc(4);length.writeUInt32BE(data.length);checksum.writeUInt32BE(crc(Buffer.concat([name,data])));return Buffer.concat([length,name,data,checksum]);};
  const header=Buffer.alloc(13);header.writeUInt32BE(16);header.writeUInt32BE(16,4);header[8]=8;header[9]=2;
  const rows=Buffer.concat(Array.from({length:16},()=>Buffer.from([0,...Array.from({length:16},()=>[red,green,blue]).flat()])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}

function zipEntries(path){
  // Standard-library ZIP reader is independent of the API's ZIP writer.
  return JSON.parse(execFileSync(python,['-c','import base64,json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([{"name":i.filename,"bytes":base64.b64encode(z.read(i)).decode("ascii")} for i in z.infolist()],ensure_ascii=True))',path],{encoding:'utf8',windowsHide:true})).map(item=>({...item,bytes:Buffer.from(item.bytes,'base64')}));
}
function assertArchive(entries,expected,{ordered=true}={}){
  assert.equal(entries.length,expected.length,'archive has exactly the requested immutable files');
  const actual=entries.map(item=>hash(item.bytes)),wanted=expected.map(hash);
  assert.deepEqual(ordered?actual:actual.sort(),ordered?wanted:wanted.sort(),'downloaded file bytes');
  assert.equal(new Set(entries.map(item=>item.name.toLocaleLowerCase())).size,entries.length,'entry names are unique');
  for(const {name} of entries){assert(name&&!name.includes('\\')&&!name.startsWith('/')&&!name.split('/').includes('..'),'safe ZIP entry name: '+name);}
}

test('direct downloads preserve current files, selection order and business state without Agent execution',{timeout:180000},async t=>{
  const temp=await mkdtemp(join(tmpdir(),'result-download-browser-'));
  let app,vite,browser,catalog,page;
  let forbiddenCalls=0,downloadRequests=0;
  const businessWrites=[],errors=[],downloads=[],results=[];
  let readGate,releaseRead;
  class FixtureFiles extends LocalFileStore {
    async read(id,location){if(readGate&&id==='replacement')await readGate;return super.read(id,location);}
  }
  const files=new FixtureFiles(join(temp,'files'));
  t.after(async()=>{
    releaseRead?.();
    if(page)await page.screenshot({path:join(artifacts,'final-state.png'),fullPage:true}).catch(()=>{});
    await browser?.close();await vite?.close();await app?.close();
    if(catalog?.listening)await new Promise(done=>catalog.close(done));
    assert(resolve(temp).startsWith(resolve(tmpdir())+sep));
    await rm(temp,{recursive:true,force:true,maxRetries:5});
  });
  await mkdir(artifacts,{recursive:true});
  const text={type:'string'},assetSchema={type:'object',properties:{assetId:text},required:['assetId']},assetArray={type:'array',items:assetSchema};
  const definition=(type,inputs,outputs)=>({type,version:1,label:type,description:'Synthetic download fixture',category:'test',inputSchema:{type:'object',properties:inputs},outputSchema:{type:'object',properties:outputs},defaults:{config:{},inputsValues:{}}});
  const definitions=[definition('input',{}, {files:assetArray}),definition('document.extract',{files:assetArray},{images:assetArray}),definition('image.generate',{prompt:text},{images:assetArray}),definition('image.edit',{image:assetSchema,prompt:text},{images:assetArray}),definition('output',{value:{}},{value:{}}),definition('export',{files:assetArray},{file:assetSchema})];
  catalog=httpServer((req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.method==='GET'&&req.url==='/v1/node-definitions')return res.end(JSON.stringify({definitions}));
    if(req.method==='GET'&&req.url==='/v1/agent-resources')return res.end(JSON.stringify({instructions:[],roles:[],skills:[]}));
    forbiddenCalls++;res.statusCode=500;res.end(JSON.stringify({error:'Agent execution forbidden in download regression'}));
  });
  await new Promise(done=>catalog.listen(0,'127.0.0.1',done));
  const databasePath=join(temp,'business.sqlite');
  app=await createApp({databasePath,fileStore:files,workerEnabled:false,internalToken:'isolated-download-regression',agentUrl:`http://127.0.0.1:${catalog.address().port}`});
  app.addHook('onRequest',async request=>{
    if(request.method==='POST'&&/\/downloads(?:\?|$)/.test(request.url))downloadRequests++;
    else if(!['GET','HEAD','OPTIONS'].includes(request.method)&&!request.url.includes('/diagnostics'))businessWrites.push({method:request.method,url:request.url});
  });
  const taskId='download-project',emptyId='empty-download-project';
  await app.store.createTask({id:taskId,title:'结果下载 中文项目',requirement:'',messages:[],revision:0,createdAt:stamp,updatedAt:stamp,graph:{schemaVersion:2,nodes:[
    node('results','image.generate',40,40),node('aliases','output',420,40),node('sources','input',40,600,{config:{assetIds:['source-one','source-two']}}),
    node('extracted','document.extract',420,600),node('saved-file','export',800,600),node('candidate','image.edit',800,40,{canvasRole:'candidate'}),
  ],edges:[]}});
  await app.store.createTask({id:emptyId,title:'空项目 Empty',requirement:'',messages:[],revision:0,createdAt:stamp,updatedAt:stamp,graph:{schemaVersion:2,nodes:[],edges:[]}});
  const bytes={old:png(230,40,40),a:png(20,150,60),b:png(20,60,210),replacement:png(240,170,20),candidate:png(200,20,220),'source-one':png(20,180,190),'source-two':png(100,30,50),extracted:png(40,40,40),'saved-export':Buffer.from('Synthetic saved document result\n','utf8')};
  async function asset(id,kind,nodeId,version,filename,mimeType='image/png'){
    await files.save(id,bytes[id]);
    await app.store.insertAsset({id,taskId,kind,...(nodeId?{nodeId}:{}),...(version===undefined?{}:{version}),filename,mimeType,url:'/api/assets/'+id+'/file',metadata:{storage:files.location(id,bytes[id])},createdAt:stamp});
  }
  await asset('old','generated','results',1,'旧版.png');
  await asset('a','generated','results',2,'共享 图.png');await asset('b','generated','results',3,'共享 图.png');
  await asset('replacement','source',undefined,undefined,'当前采用 中文.png');
  await asset('source-one','source',undefined,undefined,'来源一.png');await asset('source-two','source',undefined,undefined,'来源二.png');
  await asset('extracted','extracted','extracted',1,'提取资料.png');await asset('candidate','generated','candidate',1,'未采用候选.png');
  await asset('saved-export','export','saved-file',1,'已保存结果.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  async function run(id,extra={}){await app.store.createRun({id,taskId,operation:'execute',status:'queued',inputRevision:0,createdAt:stamp,updatedAt:stamp,...extra});await app.store.claimRun(id);}
  async function record(runId,nodeId,nodeType,outputs,inputs={}){await app.store.upsertNodeRun({id:runId+'-'+nodeId,runId,taskId,nodeId,nodeType,definitionVersion:1,status:'succeeded',inputs,outputs,startedAt:stamp,finishedAt:stamp});}
  await run('initial');
  await record('initial','results','image.generate',{images:[ref('old',1),ref('a',2),ref('b',3),ref('a',2)],description:'Do not synthesize this prompt into an archive file'});
  await record('initial','aliases','output',{value:ref('a',2)});
  await record('initial','extracted','document.extract',{images:[ref('extracted',1)]});
  await record('initial','saved-file','export',{file:ref('saved-export',1,'application/vnd.openxmlformats-officedocument.wordprocessingml.document')});
  await app.store.finishRun('initial','succeeded');
  await run('candidate-run',{canvasAction:{kind:'edit',contentId:key('results'),baseAssetId:'old'},targetNodeIds:['candidate']});
  await record('candidate-run','candidate','image.edit',{images:[ref('candidate',1)]},{image:ref('old',1),prompt:'Unadopted fixture candidate'});
  await app.store.finishRun('candidate-run','succeeded');
  const adoption=await app.inject({method:'POST',url:`/api/tasks/${taskId}/canvas-images/${encodeURIComponent(key('results'))}/select`,payload:{assetId:'replacement',expectedCurrentAssetId:'old',expectedRevision:0,requestId:'fixture-adoption'}});
  assert.equal(adoption.statusCode,200,adoption.body);
  businessWrites.length=0;
  const evidence=async id=>({snapshot:await app.store.projectSnapshot(id),workspace:await app.store.workspace(id),revisions:await app.store.listTaskRevisions(id),conversationEvents:await app.store.listConversationEvents(id),runEvents:await Promise.all((await app.store.listRuns(id)).map(run=>app.store.listRunEvents(run.id)))});
  const databaseEvidence=()=>{
    const db=new DatabaseSync(databasePath,{readOnly:true});
    try{return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all()]));}
    finally{db.close();}
  };
  const baseline=await evidence(taskId),emptyBaseline=await evidence(emptyId);
  const databaseBaseline=databaseEvidence();
  assert(baseline.snapshot.runs.every(run=>run.status==='succeeded'),'fixture contains only completed synthetic work');
  assert.equal(baseline.snapshot.canvasImages.find(item=>item.id===key('results')).candidateCount,1);
  assert.equal(baseline.snapshot.canvasImages.find(item=>item.id===key('results')).current.assetId,'replacement');
  await writeFile(join(artifacts,'before.json'),JSON.stringify(baseline,null,2));
  const apiUrl=await app.listen({host:'127.0.0.1',port:0});
  async function apiArchive(body,name){
    const response=await fetch(`${apiUrl}/api/tasks/${taskId}/downloads`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200,await response.clone().text());assert.match(response.headers.get('content-type'),/application\/zip/);
    assert.match(response.headers.get('content-disposition'),/filename\*=UTF-8''/i);
    const path=join(artifacts,name);await writeFile(path,Buffer.from(await response.arrayBuffer()));return zipEntries(path);
  }
  await t.test('real HTTP archive deduplicates current results and preserves duplicate selected positions',async()=>{
    assertArchive(await apiArchive({scope:'all'},'api-all.zip'),[bytes.replacement,bytes.a,bytes.b,bytes['saved-export']],{ordered:false});
    const selected=[{contentId:key('results',2),assetId:'b',version:3},{contentId:key('results',1),assetId:'a',version:2},{contentId:key('results',3),assetId:'a',version:2}];
    assertArchive(await apiArchive({scope:'selected',items:selected},'api-selected.zip'),[bytes.b,bytes.a,bytes.a]);
    assertArchive(await apiArchive({scope:'selected',items:[{assetId:'source-two'},{assetId:'source-one'}]},'api-source-selected.zip'),[bytes['source-two'],bytes['source-one']]);
    const response=await fetch(`${apiUrl}/api/assets/replacement/file`);assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes.replacement);
    results.push('API all/current exclusion + selected positions/order + explicit source + exact single bytes');
  });
  vite=await createServer({configFile:join(repo,'frontend/vite.config.ts'),cacheDir:join(temp,'vite-cache'),root:join(repo,'frontend'),logLevel:'error',server:{host:'127.0.0.1',port:0,proxy:{'/api':apiUrl}}});await vite.listen();
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE?pathToFileURL(process.env.PLAYWRIGHT_MODULE).href:'playwright');
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{}),args:['--disable-background-networking']});
  page=await browser.newPage({acceptDownloads:true,locale:'zh-CN',viewport:{width:1440,height:1000}});
  page.on('pageerror',error=>errors.push(String(error)));
  page.on('download',download=>downloads.push(download.suggestedFilename()));
  await page.addInitScript(()=>{if(!localStorage.getItem('canvasweave:locale'))localStorage.setItem('canvasweave:locale','zh-CN');});
  const home=vite.resolvedUrls.local[0];
  async function open(id=taskId){await page.goto(home+'?task='+id);await page.locator('.task-actions').waitFor();}
  async function downloaded(control,name,expected,{zip=true,ordered=true}={}){
    const event=page.waitForEvent('download');await control.click();const download=await event;
    assert.equal(await download.failure(),null);const suggested=download.suggestedFilename();assert(suggested&&!/[\\/]/.test(suggested),'safe suggested filename');
    if(zip)assert.match(suggested,/\.zip$/i);else assert.equal(suggested,'当前采用 中文.png');
    const path=join(artifacts,name);await download.saveAs(path);
    if(zip)assertArchive(zipEntries(path),expected,{ordered});else assert.deepEqual(await readFile(path),expected[0]);
    return {suggested,path};
  }
  await open();
  await t.test('Chinese desktop downloads all current results and direct current image bytes',async()=>{
    await downloaded(page.locator('[data-download="all"]'),'browser-all-zh.zip',[bytes.replacement,bytes.a,bytes.b,bytes['saved-export']],{ordered:false});
    await page.locator('.layout-tabs').getByRole('button',{name:'画布',exact:true}).click();
    const current=page.locator('article[data-node-id="results"] .image-tile').first();
    await current.locator('img').waitFor();assert.equal(await current.locator('img').evaluate(img=>img.complete&&img.naturalWidth===16),true,'real synthetic PNG renders');
    await downloaded(current.locator('[data-download="canvas-image"]'),'browser-current-zh.png',[bytes.replacement],{zip:false});
    await page.screenshot({path:join(artifacts,'desktop-current-zh.png'),fullPage:true});
    results.push('Browser Chinese desktop all + direct current image');
  });
  await t.test('canvas multiselection downloads in user order including two positions of one file',async()=>{
    const slots=page.locator('article[data-node-id="results"] .image-slot');
    await slots.nth(2).click();await slots.nth(1).click({modifiers:['Shift']});await slots.nth(3).click({modifiers:['Shift']});
    assert.equal(await page.locator('article[data-node-id="results"] .image-slot[aria-pressed="true"]').count(),3);
    await downloaded(page.locator('[data-download="canvas-selected"]'),'browser-canvas-selected.zip',[bytes.b,bytes.a,bytes.a]);
    assert.equal(await page.locator('article[data-node-id="results"] .image-slot[aria-pressed="true"]').count(),3,'downloads retain selection');
    results.push('Browser canvas user order + same-file positions');
  });
  await t.test('gallery preview single and selected source images use actual downloaded bytes',async()=>{
    await page.locator('article[data-node-id="sources"]').getByRole('button',{name:'查看全部图片',exact:true}).click();
    const gallery=page.getByRole('dialog',{name:/全部图片/});await gallery.waitFor();
    await gallery.locator('[data-gallery-index="2"]').getByRole('checkbox').check();await gallery.locator('[data-gallery-index="1"]').getByRole('checkbox').check();
    await downloaded(gallery.locator('[data-download="gallery-selected"]'),'browser-gallery-selected.zip',[bytes['source-two'],bytes['source-one']]);
    assert.match(await gallery.locator('.gallery-footer strong').innerText(),/2/);
    await gallery.locator('[data-gallery-index="1"]').getByRole('button',{name:'预览第 1 张图片',exact:true}).click();
    const event=page.waitForEvent('download');await gallery.locator('[data-download="gallery-current"]').click();const download=await event;
    assert.equal(download.suggestedFilename(),'来源一.png');await download.saveAs(join(artifacts,'browser-gallery-single.png'));assert.deepEqual(await readFile(join(artifacts,'browser-gallery-single.png')),bytes['source-one']);
    await page.keyboard.press('Escape');await page.keyboard.press('Escape');
    results.push('Browser gallery source selection order + preview exact single');
  });
  await t.test('packaging state prevents duplicate requests; storage errors retain selections and draft',async()=>{
    await page.locator('.layout-tabs').getByRole('button',{name:'双栏',exact:true}).click();
    const draft=page.getByRole('textbox',{name:'向助手描述要求',exact:true});await draft.fill('下载失败时保留此草稿。');
    readGate=new Promise(done=>{releaseRead=done;});const before=downloadRequests;
    const all=page.locator('[data-download="all"]');
    const event=page.waitForEvent('download');await all.click();
    await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(el=>/正在准备下载|正在打包|打包中/.test(el.textContent)));
    assert.equal(await all.isDisabled(),true);
    await all.evaluate(button=>button.click());
    assert.equal(downloadRequests,before+1,'disabled packaging button does not submit twice');
    readGate=undefined;releaseRead();releaseRead=undefined;const download=await event;await download.saveAs(join(artifacts,'browser-busy.zip'));assertArchive(zipEntries(join(artifacts,'browser-busy.zip')),[bytes.replacement,bytes.a,bytes.b,bytes['saved-export']],{ordered:false});
    await files.remove('b');const previous=downloads.length;
    await page.locator('[data-download="canvas-selected"]').click();
    await page.getByRole('alert').filter({hasText:/文件|下载|打包/}).first().waitFor();
    assert.equal(downloads.length,previous,'missing bytes offer no partial archive');
    assert.equal(await draft.inputValue(),'下载失败时保留此草稿。');
    assert.equal(await page.locator('article[data-node-id="results"] .image-slot[aria-pressed="true"]').count(),3);
    await files.save('b',bytes.b);
    await page.screenshot({path:join(artifacts,'desktop-error-zh.png'),fullPage:true});
    results.push('Busy duplicate suppression + real missing-file error + retained draft/selection');
  });
  await t.test('390px English downloads are reachable and empty projects are disabled',async()=>{
    await page.evaluate(()=>localStorage.setItem('canvasweave:locale','en'));await page.setViewportSize({width:390,height:844});await page.reload();
    const all=page.locator('[data-download="all"]');await all.waitFor();assert.equal(await all.getAttribute('aria-label'),'Download all results');
    const box=await all.boundingBox();assert(box&&box.x>=0&&box.x+box.width<=391,'mobile download control stays inside viewport');
    await downloaded(all,'browser-all-mobile-en.zip',[bytes.replacement,bytes.a,bytes.b,bytes['saved-export']],{ordered:false});
    await page.screenshot({path:join(artifacts,'mobile-all-en.png'),fullPage:true});
    await files.remove('a');const previous=downloads.length;await all.click();
    await page.getByRole('alert').filter({hasText:/download|file|archive|package/i}).first().waitFor();
    assert.equal(downloads.length,previous);await files.save('a',bytes.a);
    await page.screenshot({path:join(artifacts,'mobile-error-en.png'),fullPage:true});
    await open(emptyId);assert.equal(await page.locator('[data-download="all"]').isDisabled(),true);
    await page.screenshot({path:join(artifacts,'mobile-empty-en.png'),fullPage:true});
    results.push('390px English all + readable error/no partial ZIP + empty scope disabled');
  });
  await t.test('switching projects during packaging never offers the previous project archive',async()=>{
    await page.setViewportSize({width:1440,height:1000});await open();
    readGate=new Promise(done=>{releaseRead=done;});const previous=downloads.length;
    let finishRequest;
    const settled=new Promise(done=>{finishRequest=request=>{if(request.method()==='POST'&&new URL(request.url()).pathname.endsWith('/downloads'))done();};page.on('requestfinished',finishRequest);page.on('requestfailed',finishRequest);});
    try{
      await page.locator('[data-download="all"]').click();
      await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(el=>/Packaging|Preparing|Zipping/i.test(el.textContent)));
      await page.getByRole('combobox',{name:'Current project',exact:true}).selectOption(emptyId);
      await page.waitForURL('**?task='+emptyId);readGate=undefined;releaseRead();releaseRead=undefined;
      await settled;await page.evaluate(()=>new Promise(done=>setTimeout(done,50)));
      assert.equal(downloads.length,previous,'a disposed project download cannot offer an archive');
      assert.equal(await page.locator('[data-download="all"]').isDisabled(),true);
      results.push('Async project navigation discards old project download');
    }finally{page.off('requestfinished',finishRequest);page.off('requestfailed',finishRequest);readGate=undefined;releaseRead?.();releaseRead=undefined;}
  });
  await t.test('downloads leave task revisions, graph, assets, runs, workspace and events unchanged',async()=>{
    const after=await evidence(taskId);await writeFile(join(artifacts,'after.json'),JSON.stringify(after,null,2));
    assert.deepEqual(after,baseline);assert.deepEqual(await evidence(emptyId),emptyBaseline);
    assert.deepEqual(databaseEvidence(),databaseBaseline,'all persistent business tables remain byte-for-byte equivalent');
    assert.deepEqual(businessWrites,[],'only read-only download POSTs are allowed');assert.equal(forbiddenCalls,0,'Agent/provider execution is forbidden');assert.deepEqual(errors,[]);
    assert.equal(after.snapshot.assets.length,9);assert.equal(after.snapshot.task.graph.nodes.length,6);
    results.push('Full business-state comparison + zero Agent requests + no saved export created');
    await writeFile(join(artifacts,'result.json'),JSON.stringify({ok:true,cases:results,downloadRequests,downloads,businessWrites,forbiddenCalls,errors},null,2));
  });
});
