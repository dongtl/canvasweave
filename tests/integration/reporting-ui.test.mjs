// Isolated browser regression: actual frontend/API, synthetic files, no provider execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer as httpServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createApp} from '../../api/src/app.ts';
import {LocalFileStore} from '../../api/src/files.ts';
import {createServer} from '../../frontend/node_modules/vite/dist/node/index.js';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const python=process.env.CANVAS_TEST_PYTHON??(process.platform==='win32'?'python':'python3');

test('task overview opens saved chat summaries and inline legacy records without execution', {timeout:120000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'task-report-ui-'));
  let app,vite,browser,catalog;
  t.after(async()=>{
    await browser?.close();await vite?.close();await app?.close();
    if(catalog?.listening)await new Promise(resolve=>catalog.close(resolve));
    assert(resolve(dir).startsWith(resolve(tmpdir())+sep));
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE?pathToFileURL(process.env.PLAYWRIGHT_MODULE).href:'playwright');
  const definitions=JSON.parse(execFileSync(python,['-c','import json; from agent.node_definitions import list_definitions; print(json.dumps(list_definitions("doubao-seedream-5-0-lite-260128")))'],{cwd:join(repo,'agent'),encoding:'utf8'}));
  let forbiddenCalls=0,businessWrites=0;
  catalog=httpServer((req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.method==='GET'&&req.url==='/v1/node-definitions')return res.end(JSON.stringify({definitions}));
    if(req.method==='GET'&&req.url==='/v1/agent-resources')return res.end(JSON.stringify({instructions:[],roles:[],skills:[]}));
    forbiddenCalls++;res.statusCode=500;res.end(JSON.stringify({error:'Execution is forbidden in this test'}));
  });
  await new Promise(resolve=>catalog.listen(0,'127.0.0.1',resolve));
  const files=new LocalFileStore(join(dir,'files'));
  app=await createApp({databasePath:join(dir,'db'),fileStore:files,workerEnabled:false,internalToken:'report-ui-only',agentUrl:`http://127.0.0.1:${catalog.address().port}`});
  app.addHook('onRequest',async request=>{
    if(request.method!=='GET'&&!request.url.includes('/diagnostics'))businessWrites++;
  });
  const call=async(method,url,payload)=>{
    const response=await app.inject({method,url,...(payload?{payload}:{}),headers:{'x-internal-token':'report-ui-only'}});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  async function seed(legacy){
    const task=await call('POST','/api/tasks',{requirement:legacy?'旧任务：制作六张图':'新任务：制作六张图'});
    const path='/api/tasks/'+task.id;
    const owner=(await call('POST',path+'/chat',{message:'制作六张图并说明结果',locale:'zh-CN'})).run;
    await app.store.claimRun(owner.id);
    const snapshot=await app.store.getTask(task.id);
    const ids=Array.from({length:6},(_,index)=>'picture-'+index);
    await call('PATCH',path+'/graph',{expectedRevision:snapshot.revision,operations:ids.map((id,index)=>({type:'add_node',node:{id,type:'image.generate',position:{x:index%3*340,y:Math.floor(index/3)*360},data:{label:'作品 '+(index+1),inputsValues:{prompt:{type:'constant',content:'Synthetic UI fixture'}}}}}))});
    await call('POST',`/internal/tasks/${task.id}/goal`,{parentRunId:owner.id,acceptance:{schemaVersion:1,revision:1,sourceMessageIds:[snapshot.messages[0].id],items:ids.map(id=>({id,description:id,role:'final',mediaType:'image',expectedCount:1,production:'independent',checks:[{id:'visible',kind:'visual',description:'Visible image'}]})),bindings:ids.map(id=>({itemId:id,nodeId:id,output:'images'}))}});
    const execution=await call('POST',path+'/runs',{operation:'execute',scope:'all'});
    await app.store.claimRun(execution.id);await app.store.finishRun(owner.id,'succeeded');
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmS8AAAAASUVORK5CYII=','base64');
    for(const nodeId of ids){
      const id=task.id+'-'+nodeId,stamp=new Date().toISOString();
      await files.save(id,png);
      await app.store.insertAsset({id,taskId:task.id,nodeId,kind:'generated',version:1,filename:nodeId+'.png',mimeType:'image/png',url:'/api/assets/'+id+'/file',metadata:{storage:files.location(id,png)},createdAt:stamp});
      await app.store.upsertNodeRun({id:'record-'+id,runId:execution.id,taskId:task.id,nodeId,nodeType:'image.generate',definitionVersion:1,status:'succeeded',inputs:{prompt:'Synthetic UI fixture'},outputs:{images:[{assetId:id,version:1}]},startedAt:stamp,finishedAt:stamp});
    }
    await app.store.finishRun(execution.id,'succeeded');
    const resume=await app.store.nextQueued('chat');await app.store.claimRun(resume.id);
    const {session}=await call('POST',`/internal/tasks/${task.id}/delivery/sessions`,{parentRunId:resume.id,requestKind:'automatic'});
    for(const batch of session.batches){
      const base=`/internal/tasks/${task.id}/delivery/sessions/${session.id}`;
      await call('POST',base+'/observations',{parentRunId:resume.id,batchId:batch.id,images:batch.images});
      await call('POST',base+'/reviews',{parentRunId:resume.id,batchId:batch.id,results:batch.assignments.map(({itemId,checkId})=>({itemId,checkId,verdict:'passed',findings:['Inspected synthetic image']}))});
    }
    await call('POST',`/internal/tasks/${task.id}/goal`,{parentRunId:resume.id,status:'completed'});
    const current=await app.store.getTask(task.id);
    const text=legacy?'平台交付验收已通过。':'六张作品已经保存在画布中，检查已完成。你可以继续选图修改。';
    await call('POST',`/internal/tasks/${task.id}/actions`,{expectedRevision:current.revision,operations:[],message:{text,refs:[],runId:resume.id}});
    if(!legacy){
      const activity=await app.store.activityDetail(task.id,'goal:'+resume.goalId);
      assert.match(activity.reportSignature,/^[a-f0-9]{64}$/);
      await call('POST',`/internal/tasks/${task.id}/runs/${resume.id}/events`,{id:'summary-'+task.id,type:'status',toolName:'delivery.task_summary',text:'任务总结已保存',summaryEvidence:{goalId:resume.goalId,signature:activity.reportSignature}});
    }
    await app.store.finishRun(resume.id,'succeeded');
    if(legacy)await app.store.workspaceEdit(task.id,async workspace=>{
      const add=items=>items.map(item=>({...item,checks:[...item.checks,{id:'coverage',kind:'structural',rule:'reference_coverage',description:'Compare with declared sources',verdict:'passed',findings:[]}]}));
      workspace.goal.acceptance.items=add(workspace.goal.acceptance.items);
      const closure=workspace.activityClosures[resume.goalId];
      closure.goal.acceptance.items=add(closure.goal.acceptance.items);
      closure.delivery.items=add(closure.delivery.items);
    });
    const saved=await app.store.getTask(task.id);
    return {taskId:task.id,messageId:saved.messages.filter(message=>message.runId===resume.id&&message.role==='assistant').at(-1).id};
  }
  const recent=await seed(false),old=await seed(true);
  const originalRuns=(await app.store.projectSnapshot(recent.taskId)).runs.length+(await app.store.projectSnapshot(old.taskId)).runs.length;
  businessWrites=0;
  const address=await app.listen({host:'127.0.0.1',port:0});
  vite=await createServer({configFile:join(repo,'frontend/vite.config.ts'),cacheDir:join(dir,'vite-cache'),root:join(repo,'frontend'),server:{host:'127.0.0.1',port:0,proxy:{'/api':address}}});
  await vite.listen();
  browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{}),args:['--disable-background-networking']});
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:960}});
  const errors=[];page.on('pageerror',error=>errors.push(String(error)));
  await page.addInitScript(()=>{if(!localStorage.getItem('canvasweave:locale'))localStorage.setItem('canvasweave:locale','zh-CN');});
  await page.goto(vite.resolvedUrls.local[0]+'?task='+recent.taskId);
  const summary=page.locator('section.current-activity').getByRole('button',{name:'查看总结',exact:true});
  await summary.waitFor();
  assert.equal(await page.getByText('本轮仍有未完成事项',{exact:true}).count(),0);
  await page.locator('.layout-tabs').getByRole('button',{name:'画布',exact:true}).click();
  await summary.click();
  await page.locator('#chat-message-'+recent.messageId).waitFor({state:'visible'});
  await page.waitForFunction(id=>document.activeElement?.id==='chat-message-'+id,recent.messageId);
  assert.match(await page.locator('#chat-message-'+recent.messageId).innerText(),/六张作品已经保存在画布/);
  const screenshots=join(repo,'api/artifacts/conversation-reporting-20261206');await mkdir(screenshots,{recursive:true});
  await page.screenshot({path:join(screenshots,'summary-desktop.png'),fullPage:true});
  await page.goto(vite.resolvedUrls.local[0]+'?task='+old.taskId);
  await page.locator('section.current-activity').getByRole('button',{name:'查看总结',exact:true}).click();
  await page.locator('#chat-task-record').waitFor({state:'visible'});
  assert.match(await page.locator('#chat-task-record').innerText(),/6/);
  assert.equal(await page.getByRole('button',{name:'补充或替换资料',exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'补充要求或调整范围',exact:true}).count(),0);
  await page.screenshot({path:join(screenshots,'summary-legacy.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>localStorage.setItem('canvasweave:locale','en'));
  await page.reload();
  await page.locator('section.current-activity').getByRole('button',{name:'View summary',exact:true}).click();
  await page.locator('#chat-task-record').waitFor({state:'visible'});
  assert.match(await page.locator('#chat-task-record').innerText(),/Task record|read.only/);
  assert.equal(await page.locator('#chat-task-record .activity-status').innerText(),'Checks incomplete');
  await page.screenshot({path:join(screenshots,'summary-mobile-en.png'),fullPage:true});
  assert.equal(businessWrites,0,'viewing summaries must not submit work or mutate messages');
  assert.equal(forbiddenCalls,0,'no Agent/provider execution');assert.deepEqual(errors,[]);
  assert.equal((await app.store.projectSnapshot(recent.taskId)).runs.length+(await app.store.projectSnapshot(old.taskId)).runs.length,originalRuns);
});
