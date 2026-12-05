// Synthetic browser fixtures only. No real credentials, projects or providers.
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const out=resolve('../api/artifacts/model-ui');await mkdir(out,{recursive:true});
const cache=await mkdtemp(join(tmpdir(),'model-ui-')),errors=[],writes=[],checks=[];
const vite=await createServer({configFile:false,cacheDir:cache,plugins:[react()],server:{host:'127.0.0.1',port:0}});await vite.listen();
const profile=(id,caps,flavor)=>({id,label:id,connectionId:'fake',connectionRevision:'a'.repeat(64),revision:id[0].repeat(64),provider:'openai',mode:'direct',baseUrl:'https://provider.invalid/v1',gateway:{},model:'test-'+id,apiFlavor:flavor,capabilitySource:'administrator',capabilities:caps,available:true});
const profiles=[profile('main',{tools:'supported',vision:'supported'},'chat_completions'),profile('image',{generate:'supported',edit:'supported',references:'supported',supportedSizes:['1024x1024'],maxReferenceImages:2},'openai_images')];
let settings={version:0,bindings:{main:'main',vision:'follow_main',imageGenerate:'image',imageEdit:'follow_image_generate'},catalog:{schemaVersion:1,revision:'a'.repeat(64),profiles,defaults:{main:'main',vision:'follow_main',imageGenerate:'image',imageEdit:'follow_image_generate'},legacy:false,managerUrl:null},checks:[]};
let browser,conflict=false,releaseSave,definitionReads=0;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
 const page=await browser.newPage({locale:'en-US',viewport:{width:1440,height:1000}});page.setDefaultTimeout(7000);page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/api/**',async route=>{const req=route.request(),path=new URL(req.url()).pathname;
  if(path==='/api/node-definitions'){definitionReads++;return route.fulfill({json:{definitions:[]}});}
  if(path==='/api/model-settings'){
   if(req.method()==='PATCH'){const body=req.postDataJSON();writes.push({path,body});if(conflict){conflict=false;settings={...settings,version:settings.version+1,bindings:{...settings.bindings,imageEdit:'image'}};return route.fulfill({status:409,json:{error:{code:'MODEL_SETTINGS_CONFLICT',message:'Model choices changed elsewhere.'}}});}
    if(releaseSave)await new Promise(resolve=>{releaseSave=resolve;});settings={...settings,version:settings.version+1,bindings:body.bindings};
   }return route.fulfill({json:settings});
  }
  if(path==='/api/model-checks'){const body=req.postDataJSON();writes.push({path,body});const check={...body,id:'check-'+writes.length,status:'succeeded',calls:body.maxCalls,createdAt:new Date().toISOString(),snapshot:{id:'test'}};settings.checks=[check,...settings.checks];return route.fulfill({json:check});}
  return route.fulfill({json:path==='/api/tasks'?{tasks:[]}:{definitions:[]}});
 });
 await page.goto(vite.resolvedUrls.local[0]);await page.getByRole('button',{name:'Model settings',exact:true}).first().click();
 const dialog=page.locator('dialog.model-settings');await dialog.locator('#model-main').waitFor();assert.equal(writes.length,0);
 await dialog.locator('.model-advanced summary').click();await dialog.locator('#model-imageEdit').selectOption('');await dialog.locator('#model-imageEdit').evaluate(el=>window.__modelSelect=el);
 await dialog.getByRole('combobox',{name:'Language',exact:true}).selectOption('zh-CN');assert.equal(await dialog.locator('#model-imageEdit').inputValue(),'');assert(await dialog.locator('#model-imageEdit').evaluate(el=>el===window.__modelSelect));checks.push('Language changes preserve draft and DOM controls');
 await dialog.getByRole('button',{name:'刷新目录与记录',exact:true}).click();await dialog.getByRole('button',{name:'保存模型选择',exact:true}).waitFor({state:'visible'});assert.equal(await dialog.locator('#model-imageEdit').inputValue(),'');
 const beforeSaveDefinitions=definitionReads;conflict=true;await dialog.getByRole('button',{name:'保存模型选择',exact:true}).click();await dialog.getByRole('button',{name:'已对照，保留我的选择'}).waitFor();assert.equal(await dialog.locator('#model-imageEdit').inputValue(),'');assert(await dialog.getByRole('button',{name:'保存模型选择',exact:true}).isDisabled());
 await dialog.getByRole('button',{name:'已对照，保留我的选择'}).click();await dialog.getByRole('button',{name:'保存模型选择',exact:true}).click();await dialog.getByText('已保存。新任务使用此选择，已有运行保留原模型。',{exact:true}).waitFor();assert.equal(settings.bindings.imageEdit,null);assert(definitionReads>beforeSaveDefinitions,'Saving models must reload active canvas definitions');checks.push('CAS conflict retains draft, requires comparison, saves latest version');
 await dialog.getByRole('combobox',{name:'测试档案',exact:true}).selectOption('main');await dialog.getByRole('button',{name:'检查配置 · 不调用模型'}).click();await dialog.getByText('检查通过 · 配置检查',{exact:true}).waitFor();assert.equal(writes.at(-1).body.maxCalls,0);
 const before=writes.length;await dialog.getByRole('button',{name:'真实调用测试…',exact:true}).click();assert.equal(writes.length,before);await dialog.getByRole('button',{name:'取消',exact:true}).click();assert.equal(writes.length,before);
 await dialog.getByRole('button',{name:'真实调用测试…',exact:true}).click();await dialog.getByRole('button',{name:'确认测试',exact:true}).click();await dialog.getByText('检查通过 · 真实测试',{exact:true}).waitFor();assert.equal(writes.at(-1).body.maxCalls,2);assert.equal(writes.at(-1).body.live,true);checks.push('Zero automatic calls; local check budget zero; live test requires explicit confirmation');
 await dialog.getByRole('combobox',{name:'语言',exact:true}).selectOption('en');await page.setViewportSize({width:390,height:844});assert(await dialog.evaluate(el=>el.getBoundingClientRect().width<=innerWidth&&el.scrollWidth<=el.clientWidth+2));await page.screenshot({path:join(out,'models-en-390.png')});checks.push('English model settings fit 390px');
 await dialog.getByRole('combobox',{name:'Language',exact:true}).selectOption('zh-CN');await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:join(out,'models-zh.png')});assert.equal(errors.length,0);await writeFile(join(out,'report.json'),JSON.stringify({checks,errors,writes},null,2));console.log(JSON.stringify({checks,errors}));
}finally{await browser?.close();await vite.close();await rm(cache,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
