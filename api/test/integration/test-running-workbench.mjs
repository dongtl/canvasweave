// Read-only checks of the instance actually serving the user, not an isolated clone.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';

function origin(name,fallback){const url=new URL(process.env[name]||fallback);assert(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname==='/',name+' must be a service origin');return url.origin;}
const api=origin('API_BASE_URL','http://127.0.0.1:8000'),web=origin('WEB_BASE_URL','http://127.0.0.1:5173');
const out=resolve(process.env.RUNNING_ARTIFACTS||'artifacts/running-workbench');await mkdir(out,{recursive:true});
assert(process.env.PLAYWRIGHT_MODULE,'Set PLAYWRIGHT_MODULE to an installed Playwright entry');
const {chromium}=await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href);
const checks=[];
async function get(path){const response=await fetch(api+path,{signal:AbortSignal.timeout(10000)});assert.equal(response.status,200,`Running API ${path}: ${response.status}`);return response.json();}
for(const path of ['/health','/ready','/api/node-definitions','/api/workflow-operations','/api/resources/workflows','/api/resources/prompts','/api/resources/skills','/api/agent-resources','/api/model-settings']){
 const value=await get(path);assert(value&&typeof value==='object');checks.push(path);
}
const settings=await get('/api/model-settings');assert(Array.isArray(settings.catalog.profiles));
const tasks=await get('/api/tasks'),taskId=process.env.RUNNING_TASK_ID;
if(taskId){assert(tasks.tasks.some(task=>task.id===taskId),'RUNNING_TASK_ID must exist');for(const suffix of ['','/workspace','/activities','/conversation-events'])await get('/api/tasks/'+encodeURIComponent(taskId)+suffix);}
const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})});
try{
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:1000}}),errors=[],blocked=[],failed=[];
 page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message));
 page.on('response',response=>{if(new URL(response.url()).pathname.startsWith('/api/')&&response.status()>=400)failed.push({path:new URL(response.url()).pathname,status:response.status()});});
 await page.route('**/api/**',route=>{
  if(['GET','HEAD','OPTIONS'].includes(route.request().method()))return route.continue();
  blocked.push({path:new URL(route.request().url()).pathname,method:route.request().method()});return route.abort();
 });
 await page.goto(web+(taskId?'/?task='+encodeURIComponent(taskId):'/'),{waitUntil:'domcontentloaded'});
 const models=page.locator('.rail-bottom').getByRole('button',{name:'模型设置',exact:true});await models.waitFor();
 await models.click();
 let dialog=page.getByRole('dialog',{name:'模型设置',exact:true});await dialog.waitFor();
 for(const purpose of ['main','vision','imageGenerate','imageEdit']){
  const field=dialog.locator('#model-'+purpose);await field.locator('option[value="'+(settings.bindings[purpose]??'')+'"]').waitFor({state:'attached'});
  assert.equal(await field.inputValue(),settings.bindings[purpose]??'');
 }
 await page.screenshot({path:join(out,'models.png')});
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 checks.push('live model entry and four loaded model selectors');
 await page.locator('.rail-bottom').getByRole('button',{name:'Agent 设置',exact:true}).click();
 dialog=page.getByRole('dialog',{name:'Agent 设置',exact:true});await dialog.waitFor();
 await dialog.getByRole('button',{name:'关闭 Agent 设置',exact:true}).click();checks.push('live Agent instructions, roles and Skills entry');
 await page.getByRole('button',{name:'资源库',exact:true}).first().click();
 dialog=page.getByRole('dialog').last();await dialog.waitFor();await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});checks.push('live resource library');
 if(taskId){
  await page.getByRole('button',{name:'项目素材',exact:true}).click();
  await page.getByRole('button',{name:'任务记录',exact:true}).click();
  await page.getByRole('button',{name:'画布工作台',exact:true}).click();
  await page.getByRole('button',{name:'添加操作',exact:true}).first().click();
  dialog=page.getByRole('dialog').last();await dialog.waitFor();await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'一键整理',exact:true}).waitFor();
  const upload=page.locator('input[type=file][multiple]').first();assert(await upload.count());
  for(const extension of ['.pptx','.docx','.pdf','.png','.webp'])assert((await upload.getAttribute('accept')).includes(extension));
  checks.push('live project assets, activity history, canvas, operation picker, layout entry and mixed upload control');
 }
 assert.deepEqual(errors,[],'Browser errors');assert.deepEqual(failed,[],'API failures in actual UI');assert.deepEqual(blocked,[],'Viewing must not trigger mutations or model checks');
 const result={passed:true,checks,projectViewsChecked:!!taskId,mutations:0,modelCalls:0};
 await writeFile(join(out,'report.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{await browser.close();}
