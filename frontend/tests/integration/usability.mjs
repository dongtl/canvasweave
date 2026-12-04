// Exercise the shipped UI with an isolated API, catalog, generated uploads and no provider access.
import assert from 'node:assert/strict';
import {createServer as httpServer} from 'node:http';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'vite';
import {root,startCoreRuntime} from '../../../api/test/integration/core-test-runtime.mjs';

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE?pathToFileURL(process.env.PLAYWRIGHT_MODULE).href:'playwright');
const out=join(root,'api/artifacts/full-product-review-20261203');
const evidence=process.env.USABILITY_EVIDENCE??String(Date.now());
assert.match(evidence,/^[a-z0-9-]+$/);
const checks=[];
const errors=[];
let modelCalls=0,runtime,vite,browser,a,b,images;
const guard=httpServer((_req,res)=>{modelCalls++;res.writeHead(500).end();});
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const input=page=>page.getByLabel('向助手描述要求',{exact:true});
const pick=(page,index,options)=>page.locator('.image-slot').nth(index).click(options);
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const chatPath=()=>'/api/tasks/'+a.id+'/chat';
const ref=i=>({contentId:i.id,assetId:i.current.assetId,...(i.current.assetVersion!==undefined?{version:i.current.assetVersion}:{})});
async function interceptChat(page,hold=false) {
  const started=deferred(),gate=deferred(),writes=[];
  await page.route('**'+chatPath(),async route=>{
    const request=route.request().postDataJSON();
    writes.push(request);started.resolve();
    if(hold&&writes.length===1)await gate.promise;
    await route.fulfill({json:{run:{id:'fixture-chat',goalId:request.reviewRequest?.goalId??'fixture-goal'}}});
  });
  return {started:started.promise,release:gate.resolve,writes};
}
async function check(name,run,{task=a,viewport={width:1440,height:970},view=''}={}) {
  if(process.env.USABILITY_CASE && !name.startsWith(process.env.USABILITY_CASE))return;
  const page=await browser.newPage({locale:'zh-CN',viewport});
  page.setDefaultTimeout(5500);
  page.setDefaultNavigationTimeout(30000); // Fresh Vite cache builds on the first navigation.
  page.on('pageerror',error=>errors.push(name+' '+error.message));
  try {
    await page.goto(vite.resolvedUrls.local[0]+'?task='+task.id+view);
    const detail=await run(page);
    checks.push({name,passed:true,detail});
    console.log('PASS '+name);
  }catch(error){
    checks.push({name,passed:false,error:error.message});
    console.error('FAIL '+name+' '+error.message);
  }finally{await page.close();}
}
async function switchTo(page,task) {
  await page.getByLabel('当前项目',{exact:true}).selectOption(task.id);
  await page.waitForFunction(id=>new URL(location.href).searchParams.get('task')===id,task.id);
  await page.getByTestId('flowgram-canvas').waitFor({state:'attached'});
}
async function send(page) {
  const response=page.waitForResponse(r=>r.url().endsWith(chatPath()));
  await button(page,'发送').click();
  await response;
  await page.waitForFunction(()=>!document.querySelector('.chat-composer textarea')?.value);
}
async function activityFixtures(page) {
  const activities=['A','B'].map(goalId=>({id:'goal:'+goalId,goalId,title:'检查 '+goalId,requirement:'核对已交付图片',status:'succeeded',
    outputCount:1,pendingIssueCount:0,resolvedIssueCount:0,canContinue:true,updatedAt:new Date().toISOString(),createdAt:new Date().toISOString(),
    requirements:[],runs:[],stages:[],outputs:[],sources:[],issues:[],openQuestions:[],notices:[],
    review:{available:true,scopeHash:'scope-'+goalId,outputs:[{assetId:'image-'+goalId,version:3,filename:goalId+'.png'}]}}));
  await page.route('**/activities**',route=>{
    const path=decodeURIComponent(new URL(route.request().url()).pathname);
    return route.fulfill({json:activities.find(item=>path.endsWith('/'+item.id))??{activities}});
  });
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'任务记录'}).click();
}
try {
  await new Promise(resolve=>guard.listen(0,'127.0.0.1',resolve));
  runtime=await startCoreRuntime({name:'full-product-review-20261203/usability-runtime',modelUrl:'http://127.0.0.1:'+guard.address().port,workerEnabled:false});
  const make=title=>runtime.request('/api/tasks','POST',{title,requirement:'隔离验证'});
  a=await make('草稿项目 A');b=await make('草稿项目 B');
  await runtime.upload(a.id,runtime.manifest.cases.filter(c=>['blue.jpg','blue.png'].includes(c.file)));
  images=(await runtime.snapshot(a.id)).canvasImages;
  assert.equal(images.length,2,'fixture must provide two real canvas positions');
  const resources=await runtime.request('/api/agent-resources');
  const frontend=join(root,'frontend');
  vite=await createServer({root:frontend,configFile:join(frontend,'vite.config.ts'),cacheDir:join(runtime.out,'vite-cache'),
    server:{host:'127.0.0.1',port:0,proxy:{'/api':runtime.apiUrl}}});
  await vite.listen();
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});

  for(const action of ['只添加操作','添加并运行'])await check('F1 '+action,async page=>{
    const writes=[];
    await page.route('**/canvas-operations',route=>{writes.push(route.request().postDataJSON());return route.fulfill({json:{}});});
    await button(page,'添加操作').first().click();await button(page,'高级流程').click();
    await page.getByLabel('搜索操作').fill('input');await button(page,'下一步：确认素材与要求').click();
    const json=page.getByRole('dialog').getByLabel('JSON 值',{exact:true}).first();
    await json.fill('{"before":1}');await json.fill('{"after":');
    assert.equal(await json.getAttribute('aria-invalid'),'true');
    await button(page,action).click();
    await page.waitForFunction(()=>document.querySelector('.operation-modal :invalid')===document.activeElement||!document.querySelector('.operation-setup'));
    assert.deepEqual(writes,[],'invalid visible JSON must not submit');
    assert.equal(await json.inputValue(),'{"after":');
    await json.fill('{"after":2}');await button(page,action).click();await page.getByRole('dialog').waitFor({state:'hidden'});
    assert.deepEqual(writes[0].node.data.inputsValues.data.content,{after:2});
  });

  await check('F2 pending send preserves next image and text',async page=>{
    const chat=await interceptChat(page,true);
    await pick(page,0);await input(page).fill('第一条');await button(page,'发送').click();await chat.started;
    await input(page).fill('第二条');await pick(page,1);chat.release();
    await page.waitForFunction(()=>!document.querySelector('.send-button').disabled);
    assert.equal(await input(page).inputValue(),'第二条');
    assert.equal(await page.locator('.canvas-context').count(),1,'next image chip disappeared');
    await send(page);assert.deepEqual(chat.writes.map(w=>w.canvasContext),[[ref(images[0])],[ref(images[1])]]);
  });

  await check('F2 pending send preserves a newly selected question and goal',async page=>{
    const goal={id:'reply-goal',taskId:a.id,requirement:'选择一个答复',status:'needs_input',plan:[],
      questions:[{id:'question-b',text:'选择哪张图片？',status:'open',nodeIds:[],options:['使用第二张图片']}]};
    const workspace=await runtime.request('/api/tasks/'+a.id+'/workspace');
    await page.route('**/workspace',route=>route.fulfill({json:{...workspace,goal}}));
    const chat=await interceptChat(page,true);
    await page.locator('.collaboration-details summary').first().click();
    await button(page,'使用第二张图片').waitFor();
    await input(page).fill('先发送');await button(page,'发送').click();await chat.started;
    await button(page,'使用第二张图片').click();chat.release();
    await page.waitForFunction(()=>!document.querySelector('.send-button').disabled);
    assert.equal(await input(page).inputValue(),'使用第二张图片');
    await send(page);assert.equal(chat.writes[1].expectedGoalId,goal.id);assert.equal(chat.writes[1].replyTo,'question-b');
  });
  await check('F3 project round trip keeps exact ordered positions and versions',async page=>{
    const chat=await interceptChat(page);
    // Same asset at two distinct positions; versioned generated data is projected
    // onto the two real uploaded positions to exercise the full wire contract.
    const snap=await runtime.snapshot(a.id);
    for(const slot of snap.canvasImages)slot.current={...slot.current,assetId:images[0].current.assetId,assetVersion:19,version:3};
    await page.route('**/api/tasks/'+a.id,route=>route.fulfill({json:snap}));await page.reload();
    await pick(page,1);await pick(page,0,{modifiers:['Shift']});await input(page).fill('按此顺序');
    await switchTo(page,b);await input(page).fill('另一份');
    await switchTo(page,a);await page.locator('.image-slot').first().waitFor();
    assert.equal(await input(page).inputValue(),'按此顺序');
    assert.equal(await page.locator('.canvas-context').count(),1,'restored draft lost both image positions');
    await send(page);
    assert.deepEqual(chat.writes[0].canvasContext,[ref(snap.canvasImages[1]),ref(snap.canvasImages[0])]);
    assert.deepEqual(chat.writes[0].contextRefs,[{assetId:images[0].current.assetId,version:19}]);
    return chat.writes[0].canvasContext;
  });
  for(const change of ['removed','replaced'])await check('F3 stale '+change+' needs explicit correction',async page=>{
    const chat=await interceptChat(page);
    await pick(page,1);await input(page).fill('引用原图');await switchTo(page,b);
    const snap=await runtime.snapshot(a.id);
    if(change==='removed')snap.canvasImages.splice(1,1);
    else snap.canvasImages[1].current={...snap.canvasImages[1].current,assetId:images[0].current.assetId,version:8};
    await page.route('**/api/tasks/'+a.id,route=>route.fulfill({json:snap}));
    await switchTo(page,a);await page.locator('.image-slot').first().waitFor();
    assert.equal(await input(page).inputValue(),'引用原图');
    await input(page).press('Enter');
    await page.waitForFunction(()=>document.querySelector('.chat-composer [role=alert]')||document.querySelector('.chat-composer textarea')?.value==='');
    assert.deepEqual(chat.writes,[],'stale position sent or retargeted');
    await page.locator('.chat-composer [role=alert]').waitFor();await pick(page,0);await send(page);
    assert.deepEqual(chat.writes[0].canvasContext,[ref(images[0])]);
  });
  await check('F3 historical image citation with a removed position remains explicit',async page=>{
    const chat=await interceptChat(page);
    const image=images[1];
    const snap=await runtime.snapshot(a.id);
    const name=snap.assets.find(asset=>asset.id===image.current.assetId).filename;
    await button(page,'放大查看'+name).click();
    await button(page.getByRole('dialog'),'引用到对话').click();
    await input(page).fill('保留原历史图');await switchTo(page,b);
    snap.canvasImages=snap.canvasImages.filter(slot=>slot.id!==image.id);
    await page.route('**/api/tasks/'+a.id,route=>route.fulfill({json:snap}));
    await switchTo(page,a);await page.locator('.image-slot').first().waitFor();
    await input(page).press('Enter');
    await page.waitForFunction(()=>document.querySelector('.chat-composer [role=alert]')||document.querySelector('.chat-composer textarea')?.value==='');
    assert.deepEqual(chat.writes,[],'removed historical position must not be sent');
    await button(page,'移除引用').click();await send(page);assert.deepEqual(chat.writes[0].contextRefs,[]);
  });
  await check('F4 settings preserve instruction role skill attachments and new drafts',async page=>{
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'Agent 设置'}).click();
    const dialog=page.getByRole('dialog',{name:'Agent 设置',exact:true});
    const [instruction,role,skill]=[resources.instructions[0],resources.roles[0],resources.skills[0]];
    const select=name=>dialog.locator('nav button').filter({hasText:name}).first().click();
    await select(instruction.name);await dialog.getByLabel('完整说明').fill('指令草稿');
    await select(role.name);await dialog.getByLabel('角色指令').fill('角色草稿');
    await select(skill.name);await dialog.getByLabel('SKILL.md 正文').fill('Skill 草稿');
    await button(dialog,'＋ 添加附件').click();await dialog.getByLabel(/附件内容/).last().fill('附件草稿');
    await button(dialog,'＋ 新增 Skill').click();await dialog.getByLabel('Skill ID',{exact:true}).fill('new-draft');
    await select(instruction.name);assert.equal(await dialog.getByLabel('完整说明').inputValue(),'指令草稿');
    await select(role.name);assert.equal(await dialog.getByLabel('角色指令').inputValue(),'角色草稿');
    await select(skill.name);assert.equal(await dialog.getByLabel('SKILL.md 正文').inputValue(),'Skill 草稿');
    assert.equal(await dialog.getByLabel(/附件内容/).last().inputValue(),'附件草稿');
    await button(dialog,'＋ 新增 Skill').click();assert.equal(await dialog.getByLabel('Skill ID',{exact:true}).inputValue(),'new-draft');
  });
  await check('F4 draft remains accessible after another editor deletes its resource',async page=>{
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'Agent 设置'}).click();
    const dialog=page.getByRole('dialog',{name:'Agent 设置',exact:true}),skill=resources.skills[0];
    await dialog.locator('nav button').filter({hasText:skill.name}).first().click();
    await dialog.getByLabel('SKILL.md 正文').fill('单独复制的修改');
    await dialog.locator('nav button').first().click();
    await page.route('**/agent-resources',route=>route.fulfill({json:{...resources,skills:resources.skills.filter(item=>item.id!==skill.id)}}));
    await button(dialog,'刷新资源').click();await dialog.getByRole('status').waitFor();
    const recovery=dialog.locator('nav button').filter({hasText:skill.id});
    assert.equal(await recovery.count(),1,'no entry to recover a removed Skill draft');
    await recovery.click();
    assert.equal(await dialog.getByLabel('SKILL.md 正文').inputValue(),'单独复制的修改');
    assert.equal(await button(dialog,'按版本保存').isDisabled(),true);
  });
  await check('F4 closing with edits explicitly confirms discard; save stays visible',async page=>{
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'Agent 设置'}).click();
    const dialog=page.getByRole('dialog',{name:'Agent 设置',exact:true});
    await dialog.locator('nav button').first().click();await dialog.getByLabel('完整说明').fill('未保存');
    let confirms=0;
    page.on('dialog',async prompt=>{confirms++;await prompt.dismiss();});
    await page.locator('.agent-settings-backdrop').click({position:{x:3,y:3}});
    assert.equal(await dialog.isVisible(),true,'backdrop discarded draft');
    await page.keyboard.press('Escape');await button(dialog,'关闭 Agent 设置').click();assert.equal(confirms,3);
    const gate=deferred(),started=deferred();
    await page.route('**/agent-resources',async route=>{started.resolve();await gate.promise;await route.fulfill({json:resources});});
    await button(dialog,'按版本保存').click();await started.promise;
    await page.locator('.agent-settings-backdrop').click({position:{x:3,y:3}});await page.keyboard.press('Escape');
    assert.equal(await button(dialog,'关闭 Agent 设置').isDisabled(),true);assert.equal(confirms,3);
    gate.resolve();await dialog.getByRole('status').waitFor();
  });

  await check('F5 lost arrange followed by semantic conflict settles rejected revision',async page=>{
    await page.locator('.image-slot').first().waitFor();
    const before=await runtime.snapshot(a.id),revisions=[],statuses=[];
    await page.route('**/graph',async route=>{
      const body=route.request().postDataJSON();
      revisions.push(body.expectedRevision);
      if(revisions.length===1){
        const node=before.task.graph.nodes[0];
        await runtime.request('/api/tasks/'+a.id+'/graph','PATCH',{expectedRevision:before.task.revision,operations:[{type:'update_node',id:node.id,data:{label:'外部改名'}}]});
        return route.abort('failed');
      }
      const response=await route.fetch();statuses.push(response.status());await route.fulfill({response});
    });
    const arrange=button(page,'一键整理');
    for(let i=0;i<3;i++){
      const done=i===0?page.waitForEvent('requestfailed',{predicate:r=>r.url().endsWith('/graph')}):page.waitForResponse(r=>r.url().endsWith('/graph'));
      await arrange.click();await done;
      await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='一键整理')?.disabled);
    }
    assert.deepEqual(revisions,[before.task.revision,before.task.revision,before.task.revision+1]);assert.deepEqual(statuses,[409,200]);
    assert.equal((await runtime.snapshot(a.id)).task.graph.nodes[0].data.label,'外部改名');
    return {revisions,statuses};
  });
  await check('F6 late review cannot block or navigate another detail',async page=>{
    const chat=await interceptChat(page,true);await activityFixtures(page);await button(page,'查看任务：检查 A').click();
    await button(page,'重新检查已有成果').click();await button(page,'确认并提交检查').click();await chat.started;
    await button(page,'返回任务记录').click();await button(page,'查看任务：检查 B').click();
    await button(page,'重新检查已有成果').click();const response=page.waitForResponse(r=>r.url().endsWith(chatPath()));
    chat.release();await response;
    const submit=page.locator('.activity-review-request button[type=submit]');
    assert.equal(await submit.isEnabled(),true,'B inherited A pending state');
    await submit.click();await page.getByRole('form',{name:'确认已有成果检查范围'}).waitFor({state:'hidden'});
    assert.deepEqual(chat.writes.map(w=>w.reviewRequest.goalId),['A','B']);assert.equal(new URL(page.url()).searchParams.get('activity'),'goal:B');
  });
  await check('R1 changed text drops the previously submitted question',async page=>{
    const goal={id:'r1-g',taskId:a.id,requirement:'答复问题',status:'needs_input',plan:[],
      questions:[{id:'r1-q',text:'选择项目',status:'open',nodeIds:[],options:['回答原问题']}]};
    const workspace=await runtime.request('/api/tasks/'+a.id+'/workspace');
    await page.route('**/workspace',route=>route.fulfill({json:{...workspace,goal}}));
    const chat=await interceptChat(page,true);
    await page.locator('.collaboration-details summary').first().click();await button(page,'回答原问题').click();
    await button(page,'发送').click();await chat.started;await input(page).fill('另一条独立消息');chat.release();
    await page.waitForFunction(()=>!document.querySelector('.send-button').disabled);await send(page);
    assert.equal(chat.writes[0].replyTo,'r1-q');assert.equal(chat.writes[1].message,'另一条独立消息');
    assert.equal(chat.writes[1].replyTo,undefined);assert.equal(chat.writes[1].expectedGoalId,undefined);
  });
  await check('R1 changing only the image clears the submitted text',async page=>{
    const chat=await interceptChat(page,true);
    await pick(page,0);await input(page).fill('只用于第一张');await button(page,'发送').click();await chat.started;
    await pick(page,1);const done=page.waitForResponse(r=>r.url().endsWith(chatPath()));
    chat.release();await done;await page.waitForFunction(()=>!document.querySelector('.composer-attach').disabled);
    assert.equal(await input(page).inputValue(),'','previous instruction remained attached to new image');
    await input(page).fill('用于第二张');await send(page);assert.deepEqual(chat.writes[1].canvasContext,[ref(images[1])]);
  });
  await check('R1 dirty Skill cannot adopt a recreated resource by id',async page=>{
    const id='r1-shared',old={id,name:'归属测试旧资源',description:'临时资源',content:'# 原始指令',enabled:true,files:[]};
    const write=body=>runtime.request('/api/agent-resources','PUT',body);
    const original=(await write({skills:[old]})).skills.find(item=>item.id===id);
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'Agent 设置'}).click();
    const dialog=page.getByRole('dialog',{name:'Agent 设置',exact:true});
    await dialog.locator('nav button').filter({hasText:old.name}).click();
    await dialog.getByLabel('SKILL.md 正文').fill('# 旧资源草稿');
    async function reload(){const response=page.waitForResponse(r=>r.url().endsWith('/agent-resources')&&r.request().method()==='GET');await button(dialog,'刷新资源').click();await response;await dialog.getByRole('status').waitFor();}
    await write({deleteSkills:[{id,expectedVersion:original.version}]});await reload();
    await dialog.getByText(/此资源已被删除/).waitFor();await dialog.locator('nav button').first().click();
    const replacement={...old,name:'同 ID 的替代资源',content:'# 新作者的正文'};
    const recreated=(await write({skills:[replacement]})).skills.find(item=>item.id===id);await reload();await dialog.locator('nav button').filter({hasText:replacement.name}).click();
    assert.equal(await dialog.getByLabel('SKILL.md 正文').inputValue(),'# 旧资源草稿');
    const writes=[];
    page.on('request',r=>{if(r.method()==='PUT' && r.url().endsWith('/agent-resources'))writes.push(r.postDataJSON());});
    if(await button(dialog,'按版本保存').isEnabled()){
      const done=page.waitForResponse(r=>r.url().endsWith('/agent-resources')&&r.request().method()==='PUT');
      await button(dialog,'按版本保存').click();await done;
    }
    const latest=(await runtime.request('/api/agent-resources')).skills.find(item=>item.id===id);
    assert.deepEqual(latest,recreated,'old draft overwrote recreated resource');
    assert(!writes.some(body=>body.skills?.some(item=>item.version!==original.version)));
    await dialog.getByRole('alert').filter({hasText:'草稿'}).waitFor();
    assert.equal(await dialog.getByLabel('SKILL.md 正文').inputValue(),'# 旧资源草稿');
    page.once('dialog',prompt=>prompt.accept());await button(dialog,'载入当前版本').click();
    assert.equal(await dialog.getByLabel('SKILL.md 正文').inputValue(),recreated.content);
    await dialog.getByLabel('SKILL.md 正文').fill('# 基于新来源进行编辑');
    const saved=page.waitForResponse(r=>r.url().endsWith('/agent-resources')&&r.request().method()==='PUT');
    await button(dialog,'按版本保存').click();assert.equal((await saved).status(),200);
    assert.equal(writes.at(-1).skills[0].version,recreated.version);
  });
  await check('R1 sidebar remount prevents a second pending review but permits another task',async page=>{
    const chat=await interceptChat(page,true);await activityFixtures(page);await button(page,'查看任务：检查 A').click();
    await button(page,'重新检查已有成果').click();await button(page,'确认并提交检查').click();await chat.started;
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'任务记录'}).click();
    await button(page,'查看任务：检查 A').click();
    const open=button(page,'重新检查已有成果');
    if(await open.isEnabled()){
      await open.click();
      if(await button(page,'确认并提交检查').isEnabled()){
        const second=page.waitForResponse(r=>r.url().endsWith(chatPath()));await button(page,'确认并提交检查').click();await second;
      }
    }
    try {
      assert.deepEqual(chat.writes.map(w=>w.reviewRequest.goalId),['A'],'duplicate distinct review ids: '+chat.writes.map(w=>w.requestId));
      await button(page,'返回任务记录').click();await button(page,'查看任务：检查 B').click();
      await button(page,'重新检查已有成果').click();await page.getByLabel('只补查未检查项').check();
      await button(page,'确认并提交检查').click();await page.getByRole('form',{name:'确认已有成果检查范围'}).waitFor({state:'hidden'});
      const first=page.waitForResponse(r=>r.url().endsWith(chatPath()));chat.release();await first;
      assert.equal(new URL(page.url()).searchParams.get('activity'),'goal:B');
      assert.deepEqual(chat.writes.map(w=>[w.reviewRequest.goalId,w.reviewRequest.mode,w.reviewRequest.scopeHash,w.contextRefs]),[
        ['A','full','scope-A',[{assetId:'image-A',version:3}]],['B','missing_only','scope-B',[{assetId:'image-B',version:3}]]]);
    } finally {chat.release();}
  });
  await check('R1 uncertain review reuses only its confirmed scope after remount',async page=>{
    const writes=[];
    await page.route('**'+chatPath(),async route=>{
      const request=route.request().postDataJSON();writes.push(request);
      if(writes.length<3)return route.abort('failed');
      await route.fulfill({json:{run:{id:'confirmed-review',goalId:'A'}}});
    });
    await activityFixtures(page);
    for(const [index,mode] of ['full','missing_only','full'].entries()){
      await button(page,'查看任务：检查 A').click();await button(page,'重新检查已有成果').click();
      if(mode==='missing_only')await page.getByLabel('只补查未检查项').check();
      const post=page.waitForRequest(r=>r.url().endsWith(chatPath()));
      await button(page,'确认并提交检查').click();await post;
      if(index<2){
        await page.getByRole('alert').filter({hasText:/失败|连接|fetch|网络/i}).first().waitFor();
        await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'任务记录'}).click();
      }else await page.getByRole('form',{name:'确认已有成果检查范围'}).waitFor({state:'hidden'});
    }
    assert.deepEqual(writes.map(item=>item.reviewRequest.mode),['full','missing_only','full']);
    assert.notEqual(writes[0].requestId,writes[1].requestId);
    assert.equal(writes[2].requestId,writes[0].requestId,'uncertain scope lost its original request identity');
  });
  await check('R2 blank canvas click cannot retain a submitted viewer citation',async page=>{
    const chat=await interceptChat(page,true),image=images[1];
    const snap=await runtime.snapshot(a.id);
    const file=snap.assets.find(asset=>asset.id===image.current.assetId);
    await button(page,'放大查看'+file.filename).click();await button(page.getByRole('dialog'),'引用到对话').click();
    await input(page).fill('引用查看器里的图片');await button(page,'发送').click();await chat.started;
    assert.deepEqual(chat.writes[0].canvasContext,[ref(image)]);
    await input(page).fill('下一条独立消息');
    const blank=await page.getByTestId('flowgram-canvas').evaluate(canvas=>{
      const box=canvas.getBoundingClientRect();
      for(let y=box.top+16;y<box.bottom-16;y+=32)for(let x=box.left+16;x<box.right-16;x+=32){
        const target=document.elementFromPoint(x,y);
        if(target && canvas.contains(target) && !target.closest('.business-node,.flow-node,button,input,textarea,select,[data-node-id]'))return {x,y};
      }
      throw Error('no visible canvas background');
    });
    await page.mouse.click(blank.x,blank.y);chat.release();
    await page.waitForFunction(()=>!document.querySelector('.send-button').disabled);
    assert.equal(await input(page).inputValue(),'下一条独立消息');
    const chips=await page.locator('.chat-composer .context-chip').count();
    await send(page);
    const {nodeIds,contextRefs,canvasContext}=chat.writes[1];
    assert.deepEqual({chips,nodeIds,contextRefs,canvasContext},{chips:0,nodeIds:[],contextRefs:[],canvasContext:undefined});
  });
  await check('R2 explicit reselection of the same image belongs to the next draft',async page=>{
    const chat=await interceptChat(page,true);
    await pick(page,1);await input(page).fill('第一步');await button(page,'发送').click();await chat.started;
    await input(page).fill('第二步');await pick(page,1);chat.release();
    await page.waitForFunction(()=>!document.querySelector('.send-button').disabled);
    assert.equal(await page.locator('.chat-composer .canvas-context').count(),1);
    await send(page);assert.deepEqual(chat.writes.map(item=>item.canvasContext),[[ref(images[1])],[ref(images[1])]]);
  });
  for(const width of [1440,390])await check('F7 empty canvas entry and guide '+width,async page=>{
    const writes=[];
    page.on('request',req=>{if(req.method()==='POST'&&/\/(chat|runs|canvas-operations)$/.test(req.url()))writes.push(req.url());});
    await input(page).fill('已有的草稿');
    await button(page,'画布').click();
    const empty=page.locator('.canvas-empty');
    assert.equal(await button(empty,'上传素材').count(),1,'missing actionable upload entry');
    await button(empty,'上传素材').click({trial:true});
    await page.screenshot({path:join(out,'usability-'+evidence+'-empty-'+width+'.png')});
    await Promise.all([page.waitForEvent('filechooser'),button(empty,'上传素材').click()]);
    await button(page,'画布操作入门').click();
    const guide=page.getByRole('dialog',{name:'画布操作入门',exact:true});
    for(const term of ['替换图片','AI 修改','候选','使用这个版本','查看版本','多选','拼成一张','更新后续结果','本地','模型','待核实'])assert((await guide.innerText()).includes(term),term);
    assert(await guide.evaluate(el=>el.getBoundingClientRect().width<=innerWidth));
    await page.screenshot({path:join(out,'usability-'+evidence+'-guide-'+width+'.png')});
    await button(guide,'关闭').click();
    await button(empty,'添加操作').click();await page.getByRole('dialog',{name:'添加操作'}).waitFor();await button(page.getByRole('dialog'),'关闭').click();
    await button(empty,'描述目标').click();await input(page).waitFor();
    assert.equal(await input(page).inputValue(),'已有的草稿');assert(await input(page).evaluate(el=>document.activeElement===el));assert.deepEqual(writes,[]);
  },{task:b,viewport:{width,height:890}});
}finally {
  await browser?.close();await vite?.close();await runtime?.close();guard.close();
  await writeFile(join(out,'usability-'+evidence+'.json'),JSON.stringify({checks,errors,modelCalls},null,2));
}
assert.equal(modelCalls,0);assert.deepEqual(errors,[]);assert(!checks.some(c=>!c.passed),'Usability regressions failed');
