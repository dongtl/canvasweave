// Isolated browser fixture: every API request is intercepted; no user project or model is accessed.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const cache=await mkdtemp(join(tmpdir(),'unified-canvas-vite-'));
const site=await createServer({configFile:false,cacheDir:cache,plugins:[react()],server:{host:'127.0.0.1',port:0,hmr:false}});
await site.listen();let browser;
const stamp='2026-12-06T02:00:00Z',id='fixture-unified',base='/api/tasks/'+id;
const node=(id,type,x)=>({id,type,definitionVersion:1,position:{x,y:100},data:{label:id,inputsValues:{text:{type:'constant',content:'原文'}}}});
const graph={schemaVersion:2,nodes:[node('input','input',40),node('parser','document.extract',440),node('text','text.template',840),node('work','image.generate',1240)],edges:[{id:'exec-1',sourceNodeID:'input',targetNodeID:'parser'},{id:'exec-2',sourceNodeID:'parser',targetNodeID:'text'},{id:'source:manual',sourceNodeID:'text',targetNodeID:'work'}]};
const task={id,title:'统一画布测试',requirement:'仅测试',revision:1,graph,messages:[],createdAt:stamp,updatedAt:stamp};
const source={id:'source:fixture-fixed',kind:'source',sourceNodeID:'parser',targetNodeID:'work',inputName:'references',assetRefs:[{assetId:'ref',version:1}],readOnly:true};
const version={id:'image',assetId:'image',version:1,assetVersion:1,origin:'generated',createdAt:stamp};
const images=[{id:'slot',nodeId:'work',output:'images',index:0,label:'work',current:version,versions:[version],candidateCount:0,pendingNodeIds:[]}];
const assets=[{id:'image',taskId:id,nodeId:'work',version:1,kind:'generated',filename:'fixture.png',mimeType:'image/png',createdAt:stamp,metadata:{}}];
const definitions=graph.nodes.map(n=>({type:n.type,version:1,label:n.id,description:n.id,category:'input',inputSchema:{type:'object',properties:{text:{type:'string'}}},outputSchema:{type:'object',properties:{text:{type:'string'}}},defaults:{inputsValues:{}}}));
let relationships=[source,{...source,id:'source:overlap',sourceNodeID:'text'}],writes=[],errors=[];
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1536,height:1024}});page.setDefaultTimeout(8500);page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{localStorage.setItem('canvas:relations:fixture-unified','false');localStorage.setItem('locale','zh-CN');});
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname,reply=json=>route.fulfill({json});
  if(path.endsWith('/events'))return route.fulfill({contentType:'text/event-stream',body:': fixture\n\n'});
  if(path.startsWith('/api/assets/'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><rect width="100" height="60" fill="blue"/></svg>'});
  if(req.method()==='GET'){
   if(path==='/api/tasks')return reply({tasks:[task]});
   if(path===base)return reply({task,assets,runs:[],nodeRuns:[],canvasImages:images,...(relationships?{canvasRelationships:relationships}:{})});
   if(path==='/api/node-definitions')return reply({definitions});
   if(path.endsWith('/workspace'))return reply({goal:null,agentTasks:[],entries:[],events:[],semanticRevision:1,layoutRevision:0});
   if(path.endsWith('/conversation-events'))return reply({events:[]});
   if(path.endsWith('/activities'))return reply({activities:[]});
   return route.fulfill({status:404,json:{}});
  }
  if(path==='/api/diagnostics/frontend')return reply({accepted:true});
  assert.equal(path,base+'/graph');const body=req.postDataJSON();writes.push(body);
  for(const op of body.operations){
   if(op.type==='set_positions'){for(const p of op.positions)graph.nodes.find(n=>n.id===p.id).position=p.position;}
   else if(op.type==='update_node'){const n=graph.nodes.find(n=>n.id===op.id);if(op.position)n.position=op.position;if(op.data)Object.assign(n.data,op.data);}
   else if(op.type==='bind_input')graph.nodes.find(n=>n.id===op.id).data.inputsValues[op.inputName]=op.value;
   else if(op.type==='set_edges')graph.edges=op.edges;
   else assert.fail('Unexpected operation '+op.type);
  }
  task.revision++;return reply(task);
 });
 await page.goto(site.resolvedUrls.local[0]+'?task='+id);
 const card=id=>page.locator('.flow-node[data-node-id="'+id+'"]');await card('work').waitFor();
 await card('parser').waitFor();await card('text').waitFor();await card('input').waitFor();
 assert.equal(await page.getByRole('button',{name:'查看完整流程',exact:true}).count(),0);
 assert.equal(await page.getByRole('button',{name:'高级编排',exact:true}).count(),0);
 assert.equal(await page.getByRole('button',{name:'运行流程',exact:true}).isVisible(),true);
 console.log('PASS old local presentation setting cannot hide preparatory nodes, execution controls or inputs');
 const sourceLine=page.locator('.canvas-source-line');await sourceLine.first().waitFor();
 const linePoint=await sourceLine.locator('svg g path').first().evaluate(path=>{
  for(const ratio of [.15,.25,.75,.85]){
   const point=path.getPointAtLength(path.getTotalLength()*ratio).matrixTransform(path.getScreenCTM());
   if(!document.elementsFromPoint(point.x,point.y).some(el=>el.closest('.flow-node')))return {x:point.x,y:point.y};
  }
  throw new Error('Fixture source line needs a clear hit target');
 });
 await page.mouse.click(linePoint.x,linePoint.y);await page.keyboard.press('Delete');await page.waitForTimeout(600);
 assert.equal(await sourceLine.count(),1);assert.equal(writes.length,0);
 console.log('PASS source line is read-only and viewing or deleting it cannot mutate execution edges');
 await page.getByRole('button',{name:'一键整理',exact:true}).click();await page.getByRole('button',{name:'撤销整理',exact:true}).waitFor();
 assert.equal(writes.length,1,JSON.stringify(writes));assert.equal(writes[0].operations[0].positions.length,4);
 assert.ok(graph.nodes.find(n=>n.id==='text').position.x>graph.nodes.find(n=>n.id==='parser').position.x);
 assert.deepEqual(graph.edges.map(e=>e.id),['exec-1','exec-2','source:manual']);
 await sourceLine.first().waitFor();
 const textCard=card('text');await textCard.locator('summary').filter({hasText:'快速编辑'}).click();
 const changed=page.waitForResponse(r=>r.url().endsWith('/graph')&&r.request().method()==='PATCH');
 await textCard.getByLabel('节点名称',{exact:true}).fill('手动文本步骤');await changed;
 assert.equal(graph.nodes.find(n=>n.id==='text').data.label,'手动文本步骤');assert.equal(graph.edges.length,3);
 const inputChanged=page.waitForResponse(r=>r.url().endsWith('/graph')&&r.request().method()==='PATCH');
 await textCard.locator('textarea').fill('用户手动修改的完整输入');await inputChanged;
 assert.deepEqual(graph.nodes.find(n=>n.id==='text').data.inputsValues.text,{type:'constant',content:'用户手动修改的完整输入'});
 await sourceLine.first().waitFor();
 console.log('PASS complete-graph organize and manual edits save without derived source edges');
 await page.getByRole('button',{name:'撤销整理',exact:true}).click();
 await page.getByRole('button',{name:'撤销整理',exact:true}).waitFor({state:'hidden'});
 const executionLine=page.locator('.gedit-flow-activity-edge').filter({has:page.locator('linearGradient[id*="text"][id*="work"]')});
 assert.equal(await executionLine.count(),1,'execution and material source must not overlap');
 const point=await executionLine.locator('svg g path').first().evaluate(path=>{const p=path.getPointAtLength(path.getTotalLength()/2).matrixTransform(path.getScreenCTM());return {x:p.x,y:p.y};});
 const removed=page.waitForResponse(r=>r.url().endsWith('/graph')&&r.request().method()==='PATCH');
 await page.mouse.click(point.x,point.y);await page.keyboard.press('Delete');await removed;
 assert.equal(graph.edges.length,2);assert.ok(!graph.edges.some(e=>e.id==='source:manual'));
 await page.waitForFunction(()=>document.querySelectorAll('.canvas-source-line').length===2);
 console.log('PASS source/execution overlap is deduplicated and the execution line can still be selected and deleted');
 relationships=undefined;await page.reload();await card('parser').waitFor();await card('text').waitFor();
 assert.equal(await page.locator('.canvas-source-line').count(),0);
 assert.deepEqual(errors,[]);console.log('PASS legacy snapshots without relationships keep the complete editable workflow');
}finally{await browser?.close();await site.close();assert.equal(resolve(join(cache,'..')),resolve(tmpdir()));await rm(cache,{recursive:true,force:true,maxRetries:5});}
