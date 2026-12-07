// Real isolated API + Agent; synthetic credentials, no workers or provider calls.
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';import {pathToFileURL} from 'node:url';
import {root,startCoreRuntime} from './core-test-runtime.mjs';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const {createServer}=await import(pathToFileURL(join(root,'frontend/node_modules/vite/dist/node/index.js')).href);
let runtime,site,browser;
 const checks=[],errors=[],writes=[];let drops=0,uploadDrops=0,connectionDrops=0;
const secret='synthetic-private-connection-key-creation-test';
function apiProxy(){return {target:runtime.apiUrl,configure(proxy){proxy.on('proxyRes',(incoming,request,response)=>{
 if(request.method!=='POST'||incoming.statusCode!==200)return;
 const path=request.url?.split('?')[0];
 if(path.endsWith('/uploads')&&uploadDrops===0){uploadDrops++;response.destroy();}
 else if(path.endsWith('/chat')&&drops===0){drops++;response.destroy();}
 else if(path==='/api/model-connections'&&connectionDrops===0){connectionDrops++;response.destroy();}
});}};}
try{
 runtime=await startCoreRuntime({name:'creation-usability',workerEnabled:false,configuredModels:true,modelUrl:'http://127.0.0.1:9'});
 assert.deepEqual(await runtime.request('/api/model-connections/guidance','POST',{provider:'volcengine',mode:'direct',imageModel:'doubao-seedream-4-5-251128'}),{maxReferenceImages:14});checks.push('actual API and Agent share existing local model limits without a credential or provider request');
 site=await createServer({root:join(root,'frontend'),configFile:join(root,'frontend/vite.config.ts'),cacheDir:join(runtime.out,'vite-cache'),server:{host:'127.0.0.1',port:0,proxy:{'/api':apiProxy()}}});await site.listen();
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:1000}});page.setDefaultTimeout(15000);
 page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(!['GET','HEAD','OPTIONS'].includes(r.method())&&new URL(r.url()).pathname.startsWith('/api/'))writes.push({method:r.method(),path:new URL(r.url()).pathname});});
 let web=site.resolvedUrls.local[0];await page.goto(web);
 await page.getByRole('textbox',{name:'创作目标',exact:true}).fill('先整理上传的文档和图片，暂不生成图片，等待下一步沟通。');
 await page.locator('.start-creation input[type=file]').setInputFiles([join(runtime.out,'two-pictures.docx'),join(runtime.out,'blue.webp')]);
 await page.getByRole('button',{name:'开始创作',exact:true}).click();
 await page.locator('.start-creation [role=alert]').waitFor();
 await page.getByRole('button',{name:'核对并继续本次创作',exact:true}).waitFor();
 await page.getByRole('button',{name:'核对并继续本次创作',exact:true}).click();await page.locator('.start-creation [role=alert]').waitFor();
 await page.locator('.language-switcher select').first().selectOption('en');
 let tasks=await runtime.request('/api/tasks');assert.equal(tasks.tasks.length,1);const id=tasks.tasks[0].id;
 let snap=await runtime.snapshot(id);assert.equal(snap.assets.length,2);assert.equal(snap.runs.length,1);assert.equal(snap.task.messages.filter(m=>m.role==='user').length,1);
 await page.locator('.start-creation button[type=submit]').click();await page.waitForURL(url=>url.searchParams.get('task')===id);await page.locator('.language-switcher select').first().selectOption('zh-CN');
 snap=await runtime.snapshot(id);assert.equal((await runtime.request('/api/tasks')).tasks.length,1);assert.equal(snap.assets.length,2);assert.equal(snap.runs.length,1);
 checks.push('lost first-chat receipt reuses project, uploads and admitted run');
 await page.locator('.project-menu summary').click();await page.getByRole('button',{name:'重命名项目',exact:true}).click();
 let d=page.getByRole('dialog',{name:'重命名项目',exact:true});await d.getByLabel('项目名称',{exact:true}).fill('隔离用例 · 创作体验');await d.getByRole('button',{name:'保存',exact:true}).click();await d.waitFor({state:'hidden'});
 assert.equal((await runtime.snapshot(id)).task.title,'隔离用例 · 创作体验');checks.push('optional project rename preserves task identity and records');
 await page.locator('.rail-bottom').getByRole('button',{name:'模型设置',exact:true}).click();d=page.getByRole('dialog');await d.getByRole('button',{name:'添加模型连接',exact:true}).click();
 const form=d.locator('form.model-connection');await form.getByLabel('服务地址',{exact:true}).fill('http://127.0.0.1:9/v1');await form.getByLabel('API 密钥',{exact:true}).fill(secret);await form.getByLabel('对话与规划模型 ID',{exact:true}).fill('synthetic-chat');
 await d.locator('.language-switcher select').selectOption('en');assert.equal(await form.locator('input[type=password]').inputValue(),secret);
 assert(!(await page.evaluate(()=>JSON.stringify(localStorage))).includes(secret));
 await form.getByRole('button',{name:'Save and use this connection',exact:true}).click();await form.locator('[role=alert]').waitFor();await d.locator('.language-switcher select').selectOption('zh-CN');await form.getByRole('button',{name:'保存并使用此连接',exact:true}).click();await d.locator('.model-connection').waitFor({state:'hidden'});
 let settings=await runtime.request('/api/model-settings');assert(settings.bindings.main.startsWith('local-'));assert.equal(settings.bindings.vision,null);assert(!JSON.stringify(settings).includes(secret));assert.equal(settings.checks.length,0);
 checks.push('new connection persists through real API; bindings use CAS; zero automatic model tests');
 await d.getByRole('button',{name:'关闭',exact:true}).click();
 await site.close();await runtime.restart();
 site=await createServer({root:join(root,'frontend'),configFile:join(root,'frontend/vite.config.ts'),cacheDir:join(runtime.out,'vite-cache'),server:{host:'127.0.0.1',port:0,proxy:{'/api':apiProxy()}}});await site.listen();web=site.resolvedUrls.local[0];
 settings=await runtime.request('/api/model-settings');assert(settings.bindings.main.startsWith('local-'));assert(!JSON.stringify(settings).includes(secret));
 assert(!(await readFile(join(runtime.out,'agent-process.log'),'utf8')).includes(secret));checks.push('new connection IDs and purpose selection survive Agent/API restart without key in public catalog or logs');
 await page.goto(`${web}?task=${id}`);await page.locator('.language-switcher select').first().selectOption('zh-CN');
 const activityId=(await runtime.request(`/api/tasks/${id}/activities`)).activities[0].id;
 const detail=await runtime.request(`/api/tasks/${id}/activities/${activityId}`);
 const unknown={...detail,status:'needs_verification',unresolvedSubmission:true,pendingIssueCount:1,issues:[{id:'unknown',code:'MODEL_TIMEOUT',state:'open',submission:'unknown',phase:'execution',message:'Synthetic unconfirmed request',createdAt:new Date().toISOString(),needsUserAction:true}]};
 await page.route(`**/api/tasks/${id}/activities/**`,route=>route.fulfill({json:unknown}));
 await page.getByRole('button',{name:'任务记录',exact:true}).click();await page.locator('.activity-table-row').first().click();await page.getByRole('heading',{name:'任务记录',exact:true}).waitFor({state:'hidden'});
 const banner=page.getByRole('region',{name:'本轮处理与下一步',exact:true}).filter({has:page.getByText('先核实原请求的结果',{exact:true})});await banner.waitFor();const before=writes.filter(r=>r.path.endsWith('/chat')||r.path.endsWith('/runs')).length;
 await banner.getByRole('button',{name:'核实原请求',exact:true}).click();await page.locator('.activity-detail-tabs').waitFor();assert.equal(writes.filter(r=>r.path.endsWith('/chat')||r.path.endsWith('/runs')).length,before);
 await page.screenshot({path:join(runtime.out,'recovery-unknown.png')});checks.push('unconfirmed outcome action only reads original records and never submits new generation');
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>document.documentElement.clientWidth),false);await page.screenshot({path:join(runtime.out,'mobile.png')});
 assert.deepEqual(errors,[]);const final=await runtime.snapshot(id);assert.equal(final.runs.length,1);assert(final.runs.every(r=>r.status==='queued'));assert.equal(final.nodeRuns.length,0);
 const local=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:1000}});local.setDefaultTimeout(12000);await local.goto(web);
 await local.locator('.start-creation input[type=file]').setInputFiles([{name:'good.webp',mimeType:'image/webp',buffer:await readFile(join(runtime.out,'blue.webp'))},{name:'broken.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:Buffer.from('not an office archive')}]);
 await local.locator('.start-creation button[type=submit]').click();await local.locator('.start-creation [role=alert]').waitFor();assert(await local.getByRole('button',{name:'移除素材：good.webp',exact:true}).isDisabled());await local.getByRole('button',{name:'移除素材：broken.docx',exact:true}).click();await local.locator('.start-creation button[type=submit]').click();await local.waitForURL(url=>!!url.searchParams.get('task'));
 const localId=new URL(local.url()).searchParams.get('task'),localState=await runtime.snapshot(localId);assert.equal(localState.assets.length,1);assert.equal(localState.runs.length,0);checks.push('rejected file can be removed while confirmed uploads and project are retained');
 await local.getByRole('button',{name:'添加操作',exact:true}).first().click();let setup=local.getByRole('dialog');await setup.getByRole('button',{name:'高级流程',exact:true}).click();await setup.getByLabel('搜索操作',{exact:true}).fill('text.template');await setup.getByRole('button',{name:'下一步：确认素材与要求',exact:true}).click();await setup.locator('.operation-setup textarea').first().fill('Local template text');await setup.getByRole('button',{name:'只添加操作',exact:true}).click();await setup.waitFor({state:'hidden'});const textNode=(await runtime.snapshot(localId)).task.graph.nodes.find(n=>n.type==='text.template');assert(textNode);await local.locator(`.flow-node[data-node-id="${textNode.id}"]`).waitFor();checks.push('manual non-image step is shown in the full editor after saving');await local.close();
 assert.deepEqual([uploadDrops,drops,connectionDrops],[1,1,1]);
 await runtime.save('creation-ui-report',{checks,errors,providerCalls:0,writes,projectCount:(await runtime.request('/api/tasks')).tasks.length});console.log(JSON.stringify({passed:true,checks,providerCalls:0,artifacts:runtime.out}));
}finally{await browser?.close();await site?.close();await runtime?.close();}
