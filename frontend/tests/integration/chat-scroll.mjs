// Real App in a separate headless browser; in-memory API/SSE fixtures only.
import assert from 'node:assert/strict';
import {createServer as createHttpServer} from 'node:http';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer as createViteServer} from 'vite';

assert(process.env.PLAYWRIGHT_MODULE,'Set PLAYWRIGHT_MODULE to the installed playwright or playwright-core entry');
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const root=fileURLToPath(new URL('../../../',import.meta.url));
const out=join(root,'api/artifacts/chat-scroll-20261209');
await mkdir(out,{recursive:true});
const now='2026-12-09T06:00:00.000Z';
const stamp=n=>new Date(Date.parse(now)+n*1000).toISOString();
const message=(id,text,index,extra={})=>({id,role:index%2?'assistant':'user',text,refs:[],createdAt:stamp(index),...extra});
const make=id=>({task:{id,title:id==='scroll-a'?'滚动项目 A':'滚动项目 B',requirement:'聊天滚动隔离测试',revision:1,
  graph:{schemaVersion:2,nodes:[],edges:[]},createdAt:now,updatedAt:now,
  messages:Array.from({length:45},(_,i)=>message(`${id}-history-${i}`,`历史第 ${i+1} 条：${'为避免遗漏，请核对素材、制作流程及保存的结果。'.repeat(8)}`,i))},
  assets:[],runs:[],nodeRuns:[],canvasImages:[],canvasRelationships:[]});
const snapshots=new Map([['scroll-a',make('scroll-a')],['scroll-b',make('scroll-b')]]);
const streams=new Map(),events=new Map([['scroll-a',[]],['scroll-b',[]]]),checks=[],errors=[],writes=[];
let vite,browser,page,imageRelease,summaryFixture=false,messageClock=100;
const heldImage=new Promise(resolve=>imageRelease=resolve);
const done=name=>{checks.push(name);console.log('PASS '+name);};
const json=(res,value)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
const emit=(taskId,type,data)=>{for(const res of streams.get(taskId)??[])res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);};
const changed=id=>{const snap=snapshots.get(id);snap.task.revision++;snap.task.updatedAt=stamp(200+snap.task.revision);emit(id,'task.updated',{revision:snap.task.revision});};
const append=(text,id='scroll-a',extra={})=>{const snap=snapshots.get(id),index=++messageClock;
  snap.task.messages.push(message(`${id}-append-${index}`,text,index,extra));changed(id);};
const summaryRun={id:'summary-run',taskId:'scroll-a',goalId:'summary-goal',operation:'chat',status:'succeeded',createdAt:stamp(1),updatedAt:stamp(2),inputRevision:1};
const summaryActivity={id:'goal:summary-goal',goalId:'summary-goal',title:'已完成的历史任务',requirement:'隔离总结定位',status:'succeeded',
  createdAt:stamp(1),updatedAt:stamp(2),outputCount:0,pendingIssueCount:0,resolvedIssueCount:0,canContinue:true,
  outputs:[],sources:[],runs:[summaryRun],stages:[],issues:[],openQuestions:[],notices:[],requirements:[],reportSignature:'summary-signature'};
const summaryWorkspace=()=>({goal:summaryFixture?{id:'summary-goal',taskId:'scroll-a',parentRunId:'summary-run',requirement:'隔离总结定位',status:'completed',plan:[],constraints:[],resumeCount:0,createdAt:stamp(1),updatedAt:stamp(2)}:null,
  agentTasks:[],entries:[],events:[],semanticRevision:0,layoutRevision:0});
function stream(type,text){
  const list=events.get('scroll-a'),sequence=list.length+1;
  const event={id:'stream-event-'+sequence,taskId:'scroll-a',runId:'stream-run',sequence,type,text,createdAt:stamp(++messageClock)};
  list.push(event);emit('scroll-a','conversation.event',event);return event;
}
const server=createHttpServer(async(req,res)=>{
  const path=decodeURIComponent(new URL(req.url,'http://fixture').pathname);
  if(path==='/api/diagnostics/frontend')return json(res,{accepted:true});
  if(req.method!=='GET'){writes.push({path,method:req.method});res.writeHead(405).end();return;}
  if(path==='/api/node-definitions')return json(res,{definitions:[]});
  if(path==='/api/tasks')return json(res,{tasks:[...snapshots.values()].map(s=>s.task)});
  if(path==='/api/test-late-image'){
    await heldImage;
    res.writeHead(200,{'Content-Type':'image/svg+xml'}).end('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="800"><rect width="240" height="800" fill="#c6d4f1"/></svg>');return;
  }
  const match=path.match(/^\/api\/tasks\/(scroll-[ab])(?:\/(.*))?$/);
  if(match){const [,id,part]=match;
    if(!part)return json(res,snapshots.get(id));
    if(part==='events'){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});res.write(': ready\n\n');
      if(!streams.has(id))streams.set(id,new Set());streams.get(id).add(res);
      req.on('close',()=>streams.get(id)?.delete(res));return;
    }
    if(part==='workspace')return json(res,id==='scroll-a'?summaryWorkspace():{goal:null,agentTasks:[],entries:[],events:[],semanticRevision:0,layoutRevision:0});
    if(part==='conversation-events')return json(res,{events:events.get(id)});
    if(part==='activities')return json(res,{activities:[]});
    if(part==='activities/goal:summary-goal')return json(res,summaryActivity);
  }
  res.writeHead(404,{'Content-Type':'application/json'}).end('{}');
});
const measure=()=>page.locator('.messages').evaluate(el=>({top:el.scrollTop,height:el.clientHeight,total:el.scrollHeight,bottom:el.scrollHeight-el.scrollTop-el.clientHeight}));
const atBottom=()=>page.waitForFunction(()=>{const el=document.querySelector('.messages');return el&&el.clientHeight>0&&el.scrollHeight-el.scrollTop-el.clientHeight<=5;},{},{timeout:5000});
const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
const stableScroll=()=>page.waitForFunction(()=>{const el=document.querySelector('.messages');if(!el)return false;const top=el.scrollTop;
  window.__chatScrollStable=Math.abs(top-(window.__chatScrollPrevious??Infinity))<0.1?(window.__chatScrollStable??0)+1:0;
  window.__chatScrollPrevious=top;return window.__chatScrollStable>=4;},{},{polling:50});
async function scrollUp(){
  const box=await page.locator('.messages').boundingBox();
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.wheel(0,-500);
  await page.waitForFunction(()=>{const el=document.querySelector('.messages');return el&&el.scrollHeight-el.scrollTop-el.clientHeight>100;});
  await stableScroll();
}
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const apiUrl='http://127.0.0.1:'+server.address().port;
  const frontend=join(root,'frontend');
  vite=await createViteServer({root:frontend,configFile:join(frontend,'vite.config.ts'),cacheDir:join(out,'vite-cache'),
    server:{host:'127.0.0.1',port:0,proxy:{'/api':apiUrl}}});await vite.listen();
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
  page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:900}});page.setDefaultTimeout(8000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>localStorage.setItem('canvasweave:locale','zh-CN'));
  await page.goto(vite.resolvedUrls.local[0]+'?task=scroll-a',{timeout:60000});
  await page.locator('.messages').waitFor();
  await atBottom();assert((await measure()).top>100);done('initial long conversation opens at the newest content');

  append('APPENDED_MESSAGE_FOLLOW '+ '实时追加的新消息内容。'.repeat(55));
  await page.getByText('APPENDED_MESSAGE_FOLLOW',{exact:false}).waitFor();await atBottom();done('new saved messages stay at the bottom');

  const streamStarted=stamp(++messageClock);
  snapshots.get('scroll-a').runs.push({id:'stream-run',taskId:'scroll-a',operation:'chat',status:'running',createdAt:streamStarted,updatedAt:streamStarted,inputRevision:1});changed('scroll-a');
  for(let i=0;i<6;i++){
    stream('text.delta',`STREAM_CHUNK_${i} `+'持续流式输出增加当前段落高度。'.repeat(30));
    await page.getByText('STREAM_CHUNK_'+i,{exact:false}).waitFor();await atBottom();
  }
  done('streaming content grows within an existing message while following');

  await page.locator('.messages-content').evaluate(el=>{
    const article=document.createElement('article');article.dataset.testLateImage='true';
    const image=document.createElement('img');image.alt='迟到的图片布局测试';image.style.cssText='display:block;width:240px;height:auto;max-width:100%';image.src='/api/test-late-image';article.append(image);el.append(article);
  });
  const beforeImage=await measure();imageRelease();
  await page.getByAltText('迟到的图片布局测试').evaluate(el=>el.decode());
  await atBottom();assert((await measure()).total>beforeImage.total+400);done('late intrinsic image layout stays followed without a new message event');
  await page.locator('[data-test-late-image]').evaluate(el=>el.remove());await atBottom();

  await scrollUp();await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();
  const held=(await measure()).top;
  append('PAUSED_APPEND '+ '查看历史时的新内容不应抢走位置。'.repeat(55));
  await page.getByText('PAUSED_APPEND',{exact:false}).waitFor();await settle();
  assert(Math.abs((await measure()).top-held)<=2);done('upward mouse wheel pauses following and saved updates preserve reading position');
  stream('text.delta','PAUSED_STREAM '+ '暂停时流式内容依然增长。'.repeat(45));
  await page.getByText('PAUSED_STREAM',{exact:false}).waitFor();await settle();
  assert(Math.abs((await measure()).top-held)<=2);done('paused streaming updates do not pull the history reader downward');

  await page.getByRole('button',{name:'回到最新',exact:true}).click();await atBottom();
  assert.equal(await page.getByRole('button',{name:'回到最新',exact:true}).count(),0);
  append('AFTER_RESUME_BUTTON '+ '点击后恢复追随最新内容。'.repeat(30));
  await page.getByText('AFTER_RESUME_BUTTON',{exact:false}).waitFor();await atBottom();done('back-to-latest button immediately scrolls and resumes following');

  await scrollUp();await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();
  const viewport=await page.locator('.messages').boundingBox();
  await page.mouse.move(viewport.x+viewport.width/2,viewport.y+viewport.height/2);await page.mouse.wheel(0,15000);await atBottom();
  await page.waitForFunction(()=>![...document.querySelectorAll('button')].some(el=>el.textContent==='回到最新'));
  append('AFTER_MANUAL_BOTTOM '+ '手动回到底部恢复追随。'.repeat(30));
  await page.getByText('AFTER_MANUAL_BOTTOM',{exact:false}).waitFor();await atBottom();done('scrolling back to the bottom restores following');

  await page.locator('.messages').focus();await page.keyboard.press('PageUp');
  await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();
  await stableScroll();
  const keyboardHeld=(await measure()).top;
  append('KEYBOARD_PAUSE '+ '键盘翻页也应暂停跟随。'.repeat(30));
  await page.getByText('KEYBOARD_PAUSE',{exact:false}).waitFor();await settle();assert(Math.abs((await measure()).top-keyboardHeld)<=2);
  await page.getByRole('button',{name:'回到最新',exact:true}).click();await atBottom();done('keyboard PageUp pauses without later message jumps');

  const scrollbar=await page.locator('.messages').evaluate(el=>{const r=el.getBoundingClientRect();return {x:r.right-3,y:r.bottom-8,width:el.offsetWidth-el.clientWidth};});
  if(scrollbar.width>0){
    await page.mouse.move(scrollbar.x,scrollbar.y);await page.mouse.down();
    await page.mouse.move(scrollbar.x,scrollbar.y-180,{steps:8});await page.mouse.up();
  }else{
    // Overlay-scrollbar hosts expose no drag target. Exercise the same native
    // scroll-event path directly, without wheel/keyboard intent handlers.
    await page.locator('.messages').evaluate(el=>{el.scrollTop-=350;});
  }
  await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();await stableScroll();
  const dragHeld=(await measure()).top;assert((await measure()).bottom>100);
  append('SCROLLBAR_PAUSED '+ '拖动滚动条后保持阅读位置。'.repeat(20));await page.getByText('SCROLLBAR_PAUSED',{exact:false}).waitFor();await settle();
  assert(Math.abs((await measure()).top-dragHeld)<=2);await page.getByRole('button',{name:'回到最新',exact:true}).click();await atBottom();done(scrollbar.width>0?'dragging the native scrollbar pauses following during new messages':'non-wheel native scroll events pause following on overlay-scrollbar hosts');

  const composer=page.getByLabel('向助手描述要求',{exact:true});
  await composer.fill('草稿不会发送\n'.repeat(16));await composer.focus();await page.keyboard.press('Home');
  append('COMPOSER_ISOLATION '+ '输入框中的导航不改变聊天跟随。'.repeat(20));
  await page.getByText('COMPOSER_ISOLATION',{exact:false}).waitFor();await atBottom();
  assert.equal(await page.getByRole('button',{name:'回到最新',exact:true}).count(),0);done('composer navigation does not pause conversation following');

  await page.setViewportSize({width:1440,height:720});await atBottom();
  await page.setViewportSize({width:1440,height:960});await atBottom();await stableScroll();
  assert.equal(await page.getByRole('button',{name:'回到最新',exact:true}).count(),0,'viewport resize must not silently disable following');done('viewport resize retains following at the newest content');
  await page.locator('.layout-tabs').getByRole('button',{name:'画布',exact:true}).click();
  append('HIDDEN_PANEL_APPEND '+ '聊天隐藏时收到的新内容。'.repeat(30));
  await page.locator('.layout-tabs').getByRole('button',{name:'双栏',exact:true}).click();
  await page.getByText('HIDDEN_PANEL_APPEND',{exact:false}).waitFor();await atBottom();done('a following conversation catches up when reopened');

  await scrollUp();await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();const hiddenHeld=(await measure()).top;
  await page.locator('.layout-tabs').getByRole('button',{name:'画布',exact:true}).click();append('HIDDEN_WHILE_PAUSED');
  await page.locator('.layout-tabs').getByRole('button',{name:'双栏',exact:true}).click();await page.getByText('HIDDEN_WHILE_PAUSED',{exact:false}).waitFor();await settle();
  assert(Math.abs((await measure()).top-hiddenHeld)<=2);done('a paused conversation keeps its history position when reopened');

  await page.getByLabel('当前项目',{exact:true}).selectOption('scroll-b');await page.waitForURL(/task=scroll-b/);await atBottom();
  append('PROJECT_B_FOLLOW '+ '另一个项目默认展示最新。'.repeat(30),'scroll-b');await page.getByText('PROJECT_B_FOLLOW',{exact:false}).waitFor();await atBottom();done('switching projects starts a fresh following conversation');
  await page.getByLabel('当前项目',{exact:true}).selectOption('scroll-a');await page.waitForURL(/task=scroll-a/);await atBottom();

  const history=snapshots.get('scroll-a').task.messages[1];history.text='SAVED_SUMMARY_NEAR_START '+history.text;history.runId='summary-run';
  snapshots.get('scroll-a').runs.push(summaryRun);summaryFixture=true;
  const summaryEvent={id:'summary-proof',taskId:'scroll-a',runId:'summary-run',sequence:events.get('scroll-a').length+1,type:'status',toolName:'delivery.task_summary',summaryEvidence:{goalId:'summary-goal',signature:'summary-signature'},createdAt:stamp(2)};
  events.get('scroll-a').push(summaryEvent);emit('scroll-a','conversation.event',summaryEvent);changed('scroll-a');emit('scroll-a','workspace.updated',{});
  await page.getByRole('button',{name:'查看总结',exact:true}).waitFor();await atBottom();
  await page.getByRole('button',{name:'查看总结',exact:true}).click();
  await page.waitForFunction(()=>{const area=document.querySelector('.messages'),target=document.getElementById('chat-message-scroll-a-history-1');if(!area||!target)return false;const a=area.getBoundingClientRect(),b=target.getBoundingClientRect();return b.top>=a.top-5&&b.top<a.top+100&&area.scrollHeight-area.scrollTop-area.clientHeight>500;});
  const summaryTop=(await measure()).top;append('SUMMARY_READING_UPDATE '+ '查看总结时不应跳到最新。'.repeat(25));
  await page.getByText('SUMMARY_READING_UPDATE',{exact:false}).waitFor();await settle();assert(Math.abs((await measure()).top-summaryTop)<=2);done('explicit task-summary navigation stays on the historical summary during updates');

  await page.getByRole('button',{name:'回到最新',exact:true}).click();await atBottom();
  await page.getByRole('combobox',{name:'语言',exact:true}).selectOption('en');
  await scrollUp();await page.getByRole('button',{name:'Back to latest',exact:true}).waitFor();
  await page.getByRole('button',{name:'Back to latest',exact:true}).click();await atBottom();done('English back-to-latest control restores following');
  await page.screenshot({path:join(out,'chat-follow-desktop.png')});

  await page.close();
  page=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:844},hasTouch:true,isMobile:true});page.setDefaultTimeout(8000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>localStorage.setItem('canvasweave:locale','zh-CN'));
  await page.goto(vite.resolvedUrls.local[0]+'?task=scroll-b',{timeout:30000});await page.locator('.messages').waitFor();await atBottom();
  const touchBox=await page.locator('.messages').boundingBox(),touchX=touchBox.x+touchBox.width/2,touchStart=touchBox.y+touchBox.height*0.25;
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:touchX,y:touchStart}]});
  for(let i=1;i<=8;i++)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:touchX,y:touchStart+Math.min(180,touchBox.height*0.55)*i/8}]});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await page.getByRole('button',{name:'回到最新',exact:true}).waitFor();await stableScroll();
  const touchHeld=(await measure()).top;
  append('MOBILE_PAUSED '+ '移动端查看历史时不要跳走。'.repeat(20),'scroll-b');await page.getByText('MOBILE_PAUSED',{exact:false}).waitFor();await settle();
  assert(Math.abs((await measure()).top-touchHeld)<=2);await page.screenshot({path:join(out,'chat-paused-mobile.png')});
  await page.getByRole('button',{name:'回到最新',exact:true}).click();await atBottom();done('390px touch scroll pauses and back-to-latest restores following');
  await cdp.detach();
  assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);done('no page errors, business writes or model calls');

  await writeFile(join(out,'browser-result.json'),JSON.stringify({checks,errors,writes,modelCalls:0},null,2));
}catch(error){
  if(page){await page.screenshot({path:join(out,'browser-failure.png')}).catch(()=>{});await writeFile(join(out,'browser-failure-body.txt'),await page.locator('body').innerText().catch(()=>''));}
  await writeFile(join(out,'browser-failure.json'),JSON.stringify({checks,errors,writes,message:error.message,
    metrics:await measure().catch(()=>null),backButtonCount:await page.getByRole('button',{name:'回到最新',exact:true}).count().catch(()=>null)},null,2));throw error;
}finally{
  imageRelease?.();for(const responses of streams.values())for(const res of responses)res.end();
  await browser?.close();await vite?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
