// Browser-only TEST FIXTURE. Every /api request is intercepted; no live project or model.
import assert from "node:assert/strict";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {resolve,join,dirname,basename} from "node:path";
import {pathToFileURL} from "node:url";
import {createServer} from "vite";
import react from "@vitejs/plugin-react";
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const out=resolve("../api/artifacts/canvas-actions-implementation/frontend");
await mkdir(out,{recursive:true});
const cacheDir=await mkdtemp(join(tmpdir(),"canvas-browser-vite-"));
const site=await createServer({cacheDir,plugins:[react()],server:{host:"127.0.0.1",port:0,strictPort:true},configFile:false});
await site.listen();
let browser;
const checks=[],errors=[];
const check=(text)=>{checks.push(text);console.log("PASS "+text);};
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:1000}});
  page.setDefaultTimeout(8500);
  page.on("pageerror",e=>errors.push(e.message));
  page.on("console",m=>{if(m.type()==="error")errors.push(m.text());});
  const now="2026-12-03T10:00:00.000Z",id="fixture-canvas",base="/api/tasks/"+id;
  const asset=(id,filename,version,kind="generated")=>({id,filename,taskId:"fixture-canvas",kind,version,mimeType:"image/png",createdAt:now,metadata:{}});
  const assets=[{...asset("sky","blue.png",8),nodeId:"source"},{...asset("forest","green.png",23),nodeId:"source"},asset("amber","upload.png",undefined,"source")];
  const v=(assetId,order,origin="generated",extra={})=>({id:assetId,assetId,version:order,assetVersion:assets.find(a=>a.id===assetId)?.version,origin,createdAt:now,...extra});
  const slot=(index,assetId)=>({id:JSON.stringify(["source","images",index]),nodeId:"source",output:"images",index,label:"测试图片",current:v(assetId,1),versions:[v(assetId,1)],candidateCount:0,pendingNodeIds:[]});
  const images=[slot(0,"sky"),slot(1,"forest")],graph={schemaVersion:2,nodes:[{id:"source",type:"image.generate",definitionVersion:1,position:{x:50,y:50},data:{label:"测试图片",inputsValues:{prompt:{type:"constant",content:"TEST ONLY"}},config:{size:"1024x1024",count:2}}}],edges:[]};
  const task={id,title:"交互测试项目",requirement:"TEST ONLY",revision:3,graph,messages:[],createdAt:now,updatedAt:now};
  const runs=[],nodeRuns=[{id:"record",nodeId:"source",runId:"seed",taskId:id,nodeType:"image.generate",status:"succeeded",inputs:{},outputs:{images:[{assetId:"sky",version:8},{assetId:"forest",version:23}]},startedAt:now}];
  images[0].versions.push(v("forest",2));
  const commandLog=[],snap=()=>({task,assets,runs,nodeRuns,canvasImages:images});
  const fields={prompt:{type:"string"},references:{type:"array",items:{type:"object"}},count:{type:"integer"},size:{type:"string"}};
  const defs=[["image.generate","生成图片",fields,{count:1,size:"1024x1024"}],["image.edit","编辑图片",{...fields,image:{type:"object"}},{size:"1024x1024"}],["image.grid","拼接图片",{images:{type:"array"},columns:{type:"integer"}},{columns:2}],["image.layout","图片排版",{image:{type:"object"},title:{type:"string"},caption:{type:"string"}},{}],["tool.export","导出文件",{files:{type:"array"}},{}],["fixture.unknown","测试目录操作",{value:{type:"string"}},{}]].map(([type,label,properties,config])=>({type,label,version:1,category:"image",description:label,inputSchema:{type:"object",properties},outputSchema:{images:{type:"array"}},defaults:{config}}));
  let editRun, updateRun;
  const run=(kind,targets,extra={})=>{const row={id:"r"+(runs.length+1),taskId:id,operation:"execute",scope:"node",targetNodeIds:targets,status:"running",createdAt:new Date(Date.now()+runs.length*1000).toISOString(),updatedAt:now,canvasAction:{kind,contentId:images[1].id,sourceSelections:{[images[1].id]:{assetId:images[1].current.assetId}},...extra}};runs.push(row);return row;};
  const fulfill=(route,value)=>route.fulfill({json:value});
  const activity=()=>({id:'legacy:r1',title:'Fixture activity',requirement:'TEST ONLY',status:'running',legacy:true,outputCount:images.length,pendingIssueCount:0,resolvedIssueCount:0,unresolvedSubmission:false,createdAt:now,updatedAt:now,canStop:true,canContinue:false,requirements:[],runs,stages:[{id:'system',title:'理解与沟通',titleSource:'system',status:'running',runIds:[],nodeIds:[],attempts:[]},{id:'authored',title:'理解与沟通',titleSource:'plan',status:'queued',runIds:[],nodeIds:[],attempts:[]}],outputs:[],sources:[],issues:[],openQuestions:[],historyFrozen:false,currentInputsChanged:false,notices:[]});
  await page.route("**/api/**",async route=>{
    const req=route.request(),url=new URL(req.url()),path=decodeURIComponent(url.pathname);
    if(path==="/api/diagnostics/frontend")return fulfill(route,{accepted:true});
    if(path.endsWith("/events"))return route.fulfill({status:200,contentType:"text/event-stream",body:": fixture\n\n"});
    if(path.startsWith("/api/assets/")&&path.endsWith("/file")){
      const name=path.split("/")[3],color={sky:"#98beda",forest:"#8bad91",amber:"#d4ae79",candidate:"#c6aed8",uploaded:"#c7a084"}[name]??"#9ba7bc";
      return route.fulfill({contentType:"image/svg+xml",body:`<svg xmlns="http://www.w3.org/2000/svg" width="150" height="100" viewBox="0 0 150 100"><rect width="150" height="100" fill="${color}"/><circle cx="35" cy="32" r="15" fill="#ffffff66"/><path d="M0 95L57 51L84 72L110 43L150 75V100H0Z" fill="#243c4944"/><text x="5" y="93" font-size="9" fill="#243749">TEST FIXTURE</text></svg>`});
    }
    if(req.method()==="GET"){
      if(path==="/api/tasks")return fulfill(route,{tasks:[task]});
      if(path===base)return fulfill(route,snap());
      if(path===base+"/workspace")return fulfill(route,{goal:null,agentTasks:[],entries:[],events:[],semanticRevision:0,layoutRevision:0});
      if(path==="/api/node-definitions")return fulfill(route,{definitions:defs});
      if(path.endsWith("/canvas-updates"))return fulfill(route,{plan:{scopeHash:"p",contentId:images[1].id,source:images[1].current,items:[{nodeId:"fusion",label:"融合结果",dependencies:[],nodeType:"image.generate",modelCalls:1,localTasks:0},{nodeId:"zip",label:"打包",dependencies:["fusion"],nodeType:"tool.export",modelCalls:0,localTasks:1}]}});
      if(path.endsWith("/conversation-events"))return fulfill(route,{events:[]});
      if(path.endsWith('/activities'))return fulfill(route,{activities:runs.length?[activity()]:[]});
      if(path.includes('/activities/'))return fulfill(route,{...activity(),id:path.split('/').at(-1)});
      return route.fulfill({status:404,json:{}});
    }
    if(path.endsWith("/uploads")){const a=asset("uploaded","fixture-upload.png",undefined,"source");assets.push(a);task.revision++;return fulfill(route,{assets:[a],task});}
    const body=req.postDataJSON();commandLog.push({path,body});
    if(path.endsWith("/graph")){
      for(const op of body.operations){assert.equal(op.type,"update_node","visible label edit only");assert.equal(op.id,"source");Object.assign(graph.nodes[0].data,op.data);}
      task.revision++;return fulfill(route,task);
    }
    if(path.endsWith("/select")){
      assert.equal(path,base+"/canvas-images/"+images[1].id+"/select");
      assert.equal(body.expectedCurrentAssetId,images[1].current.assetId);assert.equal(body.expectedRevision,task.revision);
      const img=images[1];let next=img.versions.find(v=>v.assetId===body.assetId);
      if(!next){next=v(body.assetId,img.versions.length+1,"upload");img.versions.push(next);}
      img.current=next;img.pendingNodeIds=["fusion","zip"];task.revision++;return fulfill(route,{task,images});
    }
    if(path.endsWith("/edit")){
      assert.equal(path,base+"/canvas-images/"+images[1].id+"/edit");
      if(body.prompt==="修改定位的历史图"){
        assert.equal(body.baseAssetId,"uploaded");const admitted=run("edit",["historic-focus"],{baseAssetId:body.baseAssetId});admitted.status="succeeded";return fulfill(route,{run:admitted});
      }
      assert.equal(body.baseAssetId,"forest");
      if(body.prompt==="核对历史底图位置"){const admitted=run("edit",["verified-history"],{baseAssetId:body.baseAssetId});admitted.status="succeeded";return fulfill(route,{run:admitted});}
      assert.equal(body.prompt,"保留轮廓，调亮背景");
      const nodeId="hidden-edit";graph.nodes.push({id:nodeId,type:"image.edit",definitionVersion:1,position:{x:420,y:50},data:{label:"候选处理步骤",canvasRole:"candidate",canvasTarget:images[1].id}});
      graph.edges.push({sourceNodeID:"source",targetNodeID:nodeId});
      editRun=run("edit",[nodeId],{baseAssetId:body.baseAssetId,sourceSelections:{[images[1].id]:{assetId:body.baseAssetId}}});task.revision++;return fulfill(route,{task,run:editRun,nodeId});
    }
    if(path.endsWith("/canvas-updates")){assert.deepEqual(body.nodeIds,["fusion","zip"]);updateRun=run("update",body.nodeIds);return fulfill(route,{run:updateRun});}
    if(path.endsWith("/retry")){assert.equal(path,base+"/canvas-updates/"+updateRun.id+"/retry");assert.deepEqual(body.nodeIds,["zip"]);return fulfill(route,{run:run("update",["zip"],{retryOf:updateRun.id})});}
    if(path.endsWith("/canvas-operations")){
      graph.nodes.push(body.node);graph.edges.push(...body.edges);task.revision++;
      return fulfill(route,{task,...(body.run?{run:run("operation",[body.node.id])}:{})});
    }
    if(path.endsWith("/chat")){
      const accepted=run("operation",[]);accepted.status="succeeded";
      task.messages.push({id:"m"+accepted.id,role:"user",text:body.message,refs:[],runId:accepted.id,contextRefs:body.contextRefs,canvasContext:body.canvasContext,createdAt:new Date().toISOString()});
      task.revision++;return fulfill(route,{run:accepted});
    }
    errors.push("Unexpected write "+path);return route.fulfill({status:400,json:{error:{message:"Unexpected fixture write"}}});
  });
  const url=site.resolvedUrls.local[0]+"?task="+id;
  await page.goto(url);
  const toolbar=page.getByLabel("图片操作",{exact:true}),dialog=page.getByRole("dialog");
  const pick=async(index,options={})=>page.locator(".image-slot").nth(index).click(options);
  const button=(name)=>dialog.getByRole("button",{name,exact:true});
  const shot=name=>page.screenshot({path:join(out,name+".png")});
  await page.getByRole("button",{name:"放大查看green.png",exact:true}).click();await dialog.locator(".region-surface img").waitFor();assert.equal(await dialog.locator(".version-list button").count(),1,"parallel outputs are separate slots");await dialog.getByRole("button",{name:"查看图片版本：V1",exact:true}).waitFor();await button("关闭").click();assert.equal(commandLog.length,0);check("enlarge current file without changing canvas selection");
  await pick(1);await toolbar.getByRole("button",{name:"替换图片"}).click();
  await dialog.locator('input[type=file]').setInputFiles({name:"fixture-upload.png",mimeType:"image/png",buffer:Buffer.from("fixture bytes")});
  await dialog.getByText("fixture-upload.png",{exact:true}).last().waitFor();await shot("desktop-replacement");
  await button("使用这张图片").click();await dialog.waitFor({state:"hidden"});
  assert.equal(images[0].current.assetId,"sky");assert.equal(images[1].current.assetId,"uploaded");assert.equal(runs.length,0);
  await toolbar.getByRole("button",{name:"撤销上次选用"}).click();await page.waitForFunction(()=>document.querySelectorAll(".image-slot")[1]?.textContent.includes("V1"));
  check("upload, preview, replace exactly one slot and undo without generation");
  await toolbar.getByRole("button",{name:"替换图片"}).click();await dialog.getByRole("button",{name:"upload.png",exact:true}).click();await button("使用这张图片").click();await dialog.waitFor({state:"hidden"});
  await toolbar.getByRole("button",{name:/查看版本/}).click();const writes=commandLog.length;
  await dialog.locator(".version-row").filter({hasText:"V1"}).click();assert.equal(commandLog.length,writes);await shot("desktop-history");
  await button("以此版本继续调整").click();await dialog.getByRole("textbox").first().fill("保留轮廓，调亮背景");await shot("desktop-pinned-edit");
  await button("生成修改版").click();await dialog.getByText("处理中",{exact:true}).waitFor();assert.equal(images[1].current.assetId,"amber");
  assets.push(asset("candidate","violet.png",32));const candidate=v("candidate",4,"edit",{producerNodeId:"hidden-edit",baseAssetId:"forest",candidate:true});images[1].versions.push(candidate);images[1].candidateCount=1;editRun.status="succeeded";
  graph.nodes.find(n=>n.id==="hidden-edit").data.inputsValues={prompt:{type:"constant",content:"后续修改的实时配置"}};
  nodeRuns.push({id:"candidate-proof",nodeId:"hidden-edit",runId:editRun.id,taskId:id,status:"succeeded",inputs:{prompt:"保留轮廓，调亮背景"},outputs:{images:[{assetId:"candidate"}]},startedAt:now});
  await button("对比与选用").click();await dialog.getByText("本次修改要求 · 保留轮廓，调亮背景").waitFor();
  assert.equal(await dialog.getByText("后续修改的实时配置").count(),0);check("comparison uses original producing NodeRun prompt");await shot("desktop-compare");await button("保留为候选").click();await dialog.waitFor({state:"hidden"});assert.equal(images[1].current.assetId,"amber");
  await toolbar.getByRole("button",{name:/查看版本/}).click();await dialog.locator(".version-row").filter({hasText:"V4"}).click();await button("对比候选").click();await button("使用这个版本").click();await dialog.waitFor({state:"hidden"});assert.equal(images[1].current.assetId,"candidate");
  assert.equal(await page.locator('[data-node-id="hidden-edit"]').count(),0);
  const beforeSources=commandLog.length;await toolbar.getByRole("button",{name:"查看来源",exact:true}).click();await dialog.getByRole('button',{name:'进入高级编排',exact:true}).waitFor();assert.equal(commandLog.length,beforeSources);await dialog.getByRole('button',{name:'返回画布',exact:true}).click();await toolbar.getByRole('button',{name:'取消选择',exact:true}).click();await toolbar.getByRole('button',{name:'查看完整流程',exact:true}).click();await page.locator('[data-node-id="hidden-edit"]').first().waitFor();assert.equal(commandLog.length,beforeSources);
  const card=page.locator('.flow-node[data-node-id="source"]');
  await card.locator("summary").filter({hasText:"快速编辑"}).click();
  const savedGraph=page.waitForResponse(r=>r.url().endsWith("/graph")&&r.request().method()==="PATCH");
  await card.getByRole("textbox",{name:"节点名称",exact:true}).fill("已调整名称");
  await savedGraph;assert(graph.nodes.some(n=>n.id==="hidden-edit"));assert(graph.edges.some(e=>e.targetNodeID==="hidden-edit"));
  check("editing a visible card retains hidden candidate and edges");
  await toolbar.getByRole("button",{name:"返回创作视图"}).click();
  await pick(1);
  check("historical base pinned, current preserved until use, candidate relation view toggles without graph writes");
  await toolbar.getByRole("button",{name:/更新后续结果/}).click();const boxes=dialog.getByRole("checkbox");await boxes.first().uncheck();assert.equal(await boxes.nth(1).isChecked(),false);await boxes.nth(1).check();assert.equal(await boxes.first().isChecked(),true);await shot("desktop-scope");
  await button("更新 2 项结果").click();await dialog.getByText("处理中",{exact:true}).waitFor();updateRun.status="failed";nodeRuns.push(...["fusion","zip"].map((nodeId,i)=>({id:nodeId,nodeId,runId:updateRun.id,taskId:id,status:i?"failed":"succeeded",startedAt:now,inputs:{}})));await button("重试失败项 (1)").waitFor();await shot("desktop-partial");await button("重试失败项 (1)").click();await button("返回画布").click();
  check("checkbox dependency closure, actual progress, partial success and explicit failed-only retry");
  await pick(1);await pick(0,{modifiers:["Shift"]});await toolbar.getByText("已选择 2 张图片").waitFor();await toolbar.getByRole("button",{name:"融合生成"}).click();
  await dialog.getByLabel("你希望怎么组合？").fill("保留所选顺序");await shot("desktop-setup");await button("只添加操作").click();await dialog.waitFor({state:"hidden"});
  const saved=commandLog.find(e=>e.path.endsWith("/canvas-operations")).body;assert.equal(saved.run,false);assert.deepEqual(saved.node.data.inputsValues.references.content.map(v=>v.content),[["source","images","1"],["source","images","0"]]);
  check("save-only fusion preserves exact ordered selectors and producer edges");
  await page.getByRole("button",{name:"添加操作",exact:true}).first().click();await shot("desktop-picker");await button("高级流程").click();await dialog.getByLabel("搜索操作").fill("fixture.unknown");await button("下一步：确认素材与要求").click();await button("添加并运行").click();await dialog.waitFor({state:"hidden"});
  assert.equal(commandLog.filter(e=>e.path.endsWith("/canvas-operations")).at(-1).body.node.type,"fixture.unknown");
  check("full advanced catalog can configure and run an unknown service definition");
  await page.setViewportSize({width:390,height:844});await page.reload();await page.getByRole("button",{name:"画布",exact:true}).click();await pick(0);await toolbar.getByRole("button",{name:"多选",exact:true}).click();await pick(1);await toolbar.getByRole("button",{name:"拼成一张"}).click();await shot("phone-setup");
  assert(await dialog.evaluate(d=>d.getBoundingClientRect().width<=innerWidth));await button("添加并运行").click();await dialog.waitFor({state:"hidden"});await shot("phone-canvas");
  const gridPreview=commandLog.filter(e=>e.path.endsWith("/canvas-operations")).at(-1).body.expectedImages;
  check("390px touch multi-select and local grid execution via mobile setup");
  await page.getByRole("button",{name:"对话",exact:true}).click();await page.getByLabel("向助手描述要求").fill("测试所选素材的顺序与版本");await page.getByRole("button",{name:"发送",exact:true}).click();await page.waitForFunction(()=>!document.querySelector(".canvas-context"));
  const chat=commandLog.find(e=>e.path.endsWith("/chat")).body;
  assert.deepEqual(chat.contextRefs,[{assetId:"sky",version:8},{assetId:"candidate",version:32}]);
  assert.deepEqual(chat.nodeIds,["source"]);check("conversation sends exact real asset versions and ordered selected refs");
  defs.splice(defs.findIndex(d=>d.type==="image.grid"),1);await page.reload();await page.getByRole("button",{name:"画布",exact:true}).click();await pick(0);await toolbar.getByRole("button",{name:"多选",exact:true}).click();await pick(1);await toolbar.getByRole("button",{name:"拼成一张"}).click();
  await dialog.getByText("当前目录暂未提供这个操作。",{exact:true}).waitFor();
  assert.equal(await dialog.getByRole("button",{name:"添加并生成",exact:true}).count(),0);check("unavailable local recipe never falls back to a paid operation");
  await button("关闭").click();await page.getByRole("button",{name:"放大查看violet.png",exact:true}).click();
  await dialog.getByRole("button",{name:"查看图片版本：V1",exact:true}).click();
  await dialog.getByLabel("修改说明",{exact:true}).fill("核对历史底图位置");await button("生成修改版").click();
  await dialog.getByText("生成修改候选",{exact:true}).waitFor();
  assert.equal(commandLog.at(-1).path,base+"/canvas-images/"+images[1].id+"/edit");
  check("zoom history uses slot display order and edits the clicked content ID even when a historical asset belongs to two slots");
  await button("返回画布").click();await page.setViewportSize({width:1440,height:1000});await page.getByRole("button",{name:"双栏",exact:true}).click();
  task.messages.push({id:"old-result",role:"assistant",text:"历史结果定位",refs:[{assetId:"uploaded",nodeId:"source",version:2},{assetId:"candidate",nodeId:"hidden-edit",version:32}],createdAt:new Date().toISOString()});task.revision++;
  await page.getByRole("button",{name:/fixture-upload.png.*定位到画布/}).click();
  await page.locator('.workbench-mode-switch').getByRole('button',{name:'高级编排',exact:true}).click();
  await page.locator('.flow-node[data-node-id="source"]').getByRole("button",{name:"修改图片",exact:true}).click();await dialog.locator('.region-surface img[src*="uploaded"]').waitFor();
  await dialog.getByLabel("修改说明",{exact:true}).fill("修改定位的历史图");await button("生成修改版").click();
  await dialog.getByText("生成修改候选",{exact:true}).waitFor();assert.equal(images[1].current.assetId,"candidate");await button("返回画布").click();
  await page.getByRole("button",{name:/violet.png.*定位到画布/}).click();
  const candidateCard=page.locator('.flow-node[data-node-id="hidden-edit"]');
  await candidateCard.getByRole("button",{name:"引用到对话",exact:true}).click();
  const citedCandidate=await sendText("  引用这个历史候选  ");
  assert.deepEqual(citedCandidate.nodeIds,["source"]);
  assert.deepEqual(citedCandidate.contextRefs,[{assetId:"candidate",version:32}]);
  assert.deepEqual(citedCandidate.canvasContext,[{contentId:images[1].id,assetId:"candidate",version:32}]);
  assert.equal(citedCandidate.message,"  引用这个历史候选  ");
  await toolbar.getByRole("button",{name:"返回创作视图"}).click();
  check("locating a historical result edits the displayed file and locating a hidden candidate reveals its producer");
  await page.getByRole("button",{name:"放大查看violet.png",exact:true}).click();await button("查看图片版本：V1").click();await button("引用到对话").click();
  async function sendText(text){
    const saved=page.waitForResponse(r=>r.url().endsWith("/chat")&&r.request().method()==="POST");
    await page.getByLabel("向助手描述要求",{exact:true}).fill(text);await page.getByRole("button",{name:"发送",exact:true}).click();
    await saved;await page.waitForFunction(()=>document.querySelector(".chat-composer textarea").value==="");
    return commandLog.filter(e=>e.path.endsWith("/chat")).at(-1).body;
  }
  const historic=await sendText("只处理这张历史图");
  assert.deepEqual(historic.canvasContext,[{contentId:images[1].id,assetId:"forest",version:23}]);
  for(const img of images)img.current=v("forest",img.index===0?2:1);task.revision++;
  await page.getByRole("button",{name:"刷新任务",exact:true}).click();
  for(let i=0;i<2;i++){await pick(i);await page.locator(".canvas-context").getByText(new RegExp("第 "+(i+1)+" 张")).waitFor();
    const payload=await sendText("只改选中的那张");assert.equal(payload.message,"只改选中的那张");assert.deepEqual(payload.contextRefs,[{assetId:"forest",version:23}]);
    assert.deepEqual(payload.canvasContext,[{contentId:images[i].id,assetId:"forest",version:23}]);}
  for(let i=0;i<2;i++)await page.locator("button[data-cited-content]").filter({hasText:"第 "+(i+1)+" 张"}).first().waitFor();
  check("same-file slots, scoped historical citation and saved message chips retain exact positions and true asset version");
  assert.deepEqual(gridPreview,[{contentId:images[0].id,assetId:"sky",version:8},{contentId:images[1].id,assetId:"candidate",version:32}]);
  await page.locator('.language-switcher select').first().selectOption('en');await page.getByRole('button',{name:'Task history',exact:true}).click();await page.locator('.activity-table-row').first().click();await page.locator('.recovery-stage').waitFor();assert((await page.locator('.recovery-stage').innerText()).includes('Understanding and discussion'));
  await page.locator('.activity-detail-tabs button').nth(1).click();const stageTitles=await page.locator('.activity-stage h3').allTextContents();assert.deepEqual(stageTitles,['Understanding and discussion','理解与沟通']);await page.locator('.language-switcher select').first().selectOption('zh-CN');assert.equal(await page.locator('.activity-stage h3').first().innerText(),'理解与沟通');check('system stage translation is shared by recovery and activity details; authored plan titles remain untouched');
  assert.deepEqual(errors,[]);await writeFile(join(out,"browser-report.json"),JSON.stringify({mode:"browser-fixture-test-only",checks,errors},null,2));
}finally{await browser?.close();await site.close();assert.equal(dirname(resolve(cacheDir)),resolve(tmpdir()));assert(basename(cacheDir).startsWith("canvas-browser-vite-"));await rm(cacheDir,{recursive:true,force:true,maxRetries:5});}
