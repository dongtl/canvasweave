import assert from 'node:assert/strict';
import {join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {writeFile,mkdir} from 'node:fs/promises';
import {createServer} from 'vite';
const root=fileURLToPath(new URL('../../',import.meta.url)),out=join(root,'../api/artifacts/internationalization-20261204');await mkdir(out,{recursive:true});
let browser,vite,page;const report={checks:[],pageErrors:[],consoleErrors:[],networkErrors:[],writes:[]};
try{
 vite=await createServer({configFile:join(root,'vite.config.ts'),root,cacheDir:join(out,'browser-cache'),server:{host:'127.0.0.1',port:0}});await vite.listen();
 const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
 page=await browser.newPage({locale:'en-US',viewport:{width:1440,height:1000}});page.setDefaultTimeout(6000);page.on('pageerror',e=>report.pageErrors.push(e.message));page.on('console',e=>{if(e.type()==='error')report.consoleErrors.push(e.text())});page.on('requestfailed',r=>report.networkErrors.push([r.url(),r.failure()]));page.on('response',r=>{if(r.status()>=400)report.networkErrors.push([r.url(),r.status()])});
 await page.route(url=>url.pathname.startsWith('/api/'),route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(req.method()!=='GET'){report.writes.push({path,method:req.method()});return route.fulfill({status:405,json:{}});}
  const json=path==='/api/tasks'?{tasks:[]}:path==='/api/agent-resources'?{instructions:[{name:'AGENTS.md',content:'Original policy 用户原文',version:'fixture-v1'}],roles:[],skills:[]}:{definitions:[]};return route.fulfill({json});
 });
 await page.goto(vite.resolvedUrls.local[0]);await page.locator('.app-shell').waitFor({timeout:30000});await page.getByRole('button',{name:'Create project',exact:true}).waitFor();report.checks.push('English browser starts with English project controls');
 await page.getByRole('combobox',{name:'Language',exact:true}).selectOption('zh-CN');await page.getByRole('button',{name:'新建项目',exact:true}).waitFor();report.checks.push('Switching to Chinese updates the page');
 await page.reload();await page.getByRole('button',{name:'新建项目',exact:true}).waitFor();report.checks.push('Manual locale persists on reload');
 await page.getByRole('combobox',{name:'语言',exact:true}).selectOption('en');
 await page.locator('.page-heading').getByRole('button',{name:'Create project',exact:true}).click();
 const dialog=page.locator('dialog');
 await dialog.locator('input').fill('项目 / User title');await dialog.locator('textarea').fill('原始用户要求，不自动翻译');
 await page.evaluate(async()=>{window.__app=document.querySelector('.app-shell');window.__draft=document.querySelector('dialog input');});
 await dialog.getByRole('combobox',{name:'Language',exact:true}).selectOption('zh-CN');await page.getByRole('dialog',{name:'新建项目',exact:true}).waitFor();assert.equal(await dialog.locator('input').inputValue(),'项目 / User title');
 assert.equal(await dialog.locator('textarea').inputValue(),'原始用户要求，不自动翻译');assert(await page.evaluate(()=>window.__app===document.querySelector('.app-shell')&&window.__draft===document.querySelector('dialog input')));
 report.checks.push('Open project form preserves user drafts and DOM instances across locale changes');
 await dialog.getByRole('combobox',{name:'语言',exact:true}).selectOption('en');
 await page.setViewportSize({width:390,height:844});assert(await dialog.evaluate(el=>el.getBoundingClientRect().width<=innerWidth&&el.scrollWidth<=el.clientWidth+2));
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click();assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
 await page.getByRole('combobox',{name:'Language',exact:true}).waitFor();await page.screenshot({path:join(out,'home-en-390.png')});
 report.checks.push('English home, language selector and new project form fit a 390px viewport');
 await page.locator('.home-menu summary').click();await page.getByRole('button',{name:'Agent settings',exact:true}).click();
 const settings=page.locator('.agent-settings');await settings.getByRole('button',{name:/^AGENTS\.md/}).click();const editor=settings.locator('textarea').first();await editor.waitFor();
 const original=await editor.inputValue();await editor.fill('Edited 用户原文 / draft');await editor.evaluate(el=>window.__policyEditor=el);
 await settings.getByRole('combobox',{name:'Language',exact:true}).selectOption('zh-CN');
 assert.equal(await editor.inputValue(),'Edited 用户原文 / draft');assert(await editor.evaluate(el=>el===window.__policyEditor));
 await settings.getByRole('combobox',{name:'语言',exact:true}).selectOption('en');assert.equal(await editor.inputValue(),'Edited 用户原文 / draft');
 assert(await settings.evaluate(el=>el.getBoundingClientRect().width<=innerWidth&&el.scrollWidth<=el.clientWidth+2));
 await page.screenshot({path:join(out,'agent-settings-en-390.png')});await editor.fill(original);await settings.getByRole('button',{name:'Close Agent settings',exact:true}).click();
 report.checks.push('Agent settings offers a reachable language switch and preserves edited instruction bodies at 390px');
 assert.deepEqual(report.writes,[]);assert.deepEqual(report.pageErrors,[]);report.status='passed';
}catch(error){report.status='failed';report.error=error.stack??String(error);process.exitCode=1;if(page){await page.screenshot({path:join(out,'language-browser-failure.png')}).catch(()=>{});await writeFile(join(out,'language-browser-body.txt'),await page.locator('body').innerText().catch(()=>''));}console.error(report.error);}
finally{await writeFile(join(out,'language-browser-report.json'),JSON.stringify(report,null,2));await browser?.close();await vite?.close();}
