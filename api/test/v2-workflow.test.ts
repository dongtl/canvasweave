import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/app.js';
import { ApiError, applyOperations, validateGraph, validateMaterialRefs } from '../src/domain.js';
import type { Workflow, WorkflowNode, NodeRun } from '../src/contracts.js';
import { nodeResultIsStale } from '../src/workflow-staleness.js';

const node = (id: string, type = 'llm'): WorkflowNode => ({id,type,definitionVersion:1,position:{x:0,y:0},data:{label:id}});
async function fixture(t: test.TestContext, options: {agentUrl?: string} = {}) {
  const dir = await mkdtemp(join(tmpdir(),'media-v2-'));
  const config={databasePath:join(dir,'db.sqlite'),storagePath:join(dir,'files'),workerEnabled:false,internalToken:'test-token',...options};
  const app=await createApp(config);
  t.after(async()=>{await app.close();assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  return {app,config};
}

test('v2 graph accepts extension nodes and distinct ports but rejects non-ancestor input references',()=>{
  const graph:Workflow={schemaVersion:2,nodes:[node('a','input'),node('b','condition'),node('c','acme.renderer')],edges:[
    {sourceNodeID:'a',targetNodeID:'b'},
    {sourceNodeID:'b',targetNodeID:'c',sourcePortID:'true'},
    {sourceNodeID:'b',targetNodeID:'c',sourcePortID:'false'}
  ]};
  graph.nodes[2].data.inputsValues={text:{type:'template',content:'{{a.text}}'},value:{type:'ref',content:['a','nested','text']}};
  assert.doesNotThrow(()=>validateGraph(graph));
  const invalid=structuredClone(graph);invalid.nodes[0].data.inputsValues={text:{type:'ref',content:['c','text']}};
  assert.throws(()=>validateGraph(invalid),/ancestor|upstream/i);
  const duplicate=structuredClone(graph);duplicate.edges.push({...duplicate.edges[1]});
  assert.throws(()=>validateGraph(duplicate),/duplicate/i);
});

test('node catalog proxy supplies Agent authentication and rejects an invalid upstream catalog',async t=>{
  const {app}=await fixture(t,{agentUrl:'https://agent.invalid'});
  const definition={type:'llm',version:1,label:'文本模型',category:'model',description:'文本生成',inputSchema:{},outputSchema:{},defaults:{}};
  let valid=true;
  t.mock.method(globalThis,'fetch',async (url:URL,options:RequestInit)=>{
    if (url.pathname!=='/v1/node-definitions' || new Headers(options.headers).get('x-internal-token')!=='test-token') return new Response('{}',{status:401});
    return Response.json({definitions:[valid?definition:{type:'broken'}]});
  });
  const catalog=await app.inject({method:'GET',url:'/api/node-definitions'});
  assert.equal(catalog.statusCode,200,catalog.body);assert.deepEqual(catalog.json(),{definitions:[definition]});assert(!catalog.body.includes('test-token'));
  valid=false;
  assert.equal((await app.inject({method:'GET',url:'/api/node-definitions'})).statusCode,502);
});

test('v2 constants cannot smuggle foreign or wrong-version asset references',()=>{
  const graph:Workflow={schemaVersion:2,nodes:[node('input','input')],edges:[]};
  graph.nodes[0].data.inputsValues={files:{type:'constant',content:[{assetId:'missing'}]}};
  assert.throws(()=>validateMaterialRefs(graph,[]),(error:unknown)=>error instanceof ApiError&&error.code==='INVALID_ASSET');
  const asset={id:'ours',taskId:'t',kind:'source' as const,filename:'a.png',mimeType:'image/png',version:1,url:'',metadata:{},createdAt:''};
  graph.nodes[0].data.inputsValues.files={type:'constant',content:{nested:{assetId:'ours',version:2}}};
  assert.throws(()=>validateMaterialRefs(graph,[asset]),(error:unknown)=>error instanceof ApiError&&error.code==='ASSET_REFERENCE_VERSION_MISMATCH');
  graph.nodes[0].data.inputsValues.files={type:'constant',content:[{assetId:'ours',version:1,mimeType:'image/png'}]};
  assert.doesNotThrow(()=>validateMaterialRefs(graph,[asset]));
});

test('every collection constant is checked for asset version and MIME, and the collection participates in staleness', () => {
  const graph:Workflow = {schemaVersion:2,nodes:[node('source'),node('target')],edges:[{sourceNodeID:'source',targetNodeID:'target'}]};
  const asset = {id:'ours',taskId:'t',kind:'source' as const,filename:'a.png',mimeType:'image/png',version:2,url:'',metadata:{},createdAt:''};
  const value = {type:'collection' as const,content:[
    {type:'ref' as const,content:['source','images','0']},
    {type:'constant' as const,content:[{nested:{assetId:'ours',version:2,mimeType:'image/png'}}]}
  ]};
  graph.nodes[1].data.inputsValues = {files:value};
  assert.doesNotThrow(() => validateMaterialRefs(graph,[asset]));
  for (const [changed,code] of [[{version:1},'ASSET_REFERENCE_VERSION_MISMATCH'],[{mimeType:'image/jpeg'},'ASSET_REFERENCE_MIME_MISMATCH']] as const) {
    value.content[1] = {type:'constant',content:[{nested:{assetId:'ours',version:2,mimeType:'image/png',...changed}}]};
    assert.throws(() => validateMaterialRefs(graph,[asset]),(error:unknown)=>error instanceof ApiError&&error.code===code);
  }
  const layout = structuredClone(graph);
  layout.nodes[0].position.x = 100;
  assert.equal(nodeResultIsStale(graph,layout,'target'),false);
  layout.nodes[1].data.inputsValues!.files.content.reverse();
  assert.equal(nodeResultIsStale(graph,layout,'target'),true);
});

test('v2 creation leaves output format open and port edges remain durable after reopen',async t=>{
  const {app,config}=await fixture(t);
  const response=await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'任意数量素材',count:7}});
  assert.equal(response.statusCode,200,response.body);const task=response.json();
  assert.equal(task.graph.schemaVersion,2);assert.equal(task.count,7);assert.equal(task.outputMode,undefined);
  const nodes=[node('condition','condition'),node('end','output')];
  const edges=[{sourceNodeID:'condition',targetNodeID:'end',sourcePortID:'true'},{sourceNodeID:'condition',targetNodeID:'end',sourcePortID:'false'}];
  const edited=await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[...nodes.map(n=>({type:'add_node',node:n})),{type:'set_edges',edges}]}});
  assert.equal(edited.statusCode,200,edited.body);
  const patched=applyOperations(edited.json(),[{type:'update_node',id:'end',data:{temporary:true}},{type:'update_node',id:'end',unsetData:['temporary','label'],data:{label:'replacement'}}]);
  assert.equal('temporary' in patched.graph.nodes[1].data,false);
  assert.equal(patched.graph.nodes[1].data.label,'replacement');
  await app.close();const reopened=await createApp(config);
  try {
    assert.deepEqual((await reopened.store.getTask(task.id))?.graph.edges,edges);
    const db=new DatabaseSync(config.databasePath);
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_workflow_task_edges WHERE task_id=?').get(task.id)?.n,2); } finally {db.close();}
  } finally {await reopened.close();}
});

test('v2 upload adds a bound extractor without queuing any execution',async t=>{
  const {app}=await fixture(t);
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'整理资料'}})).json();
  const boundary='v2-upload';
  const payload=Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="brief.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7 brief\r\n--${boundary}--\r\n`);
  const upload=await app.inject({method:'POST',url:`/api/tasks/${task.id}/uploads`,headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload});
  assert.equal(upload.statusCode,200,upload.body);
  const detail=(await app.inject({method:'GET',url:`/api/tasks/${task.id}`})).json();
  assert.deepEqual(detail.task.graph.nodes.map((n:WorkflowNode)=>n.type),['input','document.extract']);
  const [input,extractor]=detail.task.graph.nodes;
  assert.equal(input.data.inputsValues.files.content[0].assetId,upload.json().assets[0].id);
  assert.deepEqual(extractor.data.inputsValues.files,{type:'ref',content:[input.id,'files']});
  assert.equal(upload.json().run,undefined);assert.deepEqual(upload.json().task,detail.task);
  assert.deepEqual(detail.runs,[]);assert.equal(await app.processNextRun(),false);
  const execute=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'node',nodeId:extractor.id}})).json();
  assert.equal(execute.status,'queued');assert.deepEqual((await app.store.getSnapshot(execute.id))?.nodeIds,[extractor.id]);
});

test('node execution upserts survive reopen, remain tied to captured nodes, and reject cross-run replacement',async t=>{
  const {app,config}=await fixture(t);
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'执行节点'}})).json();
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node:node('n')} ]}});
  const execution=await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',nodeId:'n',scope:'node'}});
  assert.equal(execution.statusCode,200,execution.body);const run=execution.json();
  const record:NodeRun={id:'node-run-1',runId:run.id,taskId:task.id,nodeId:'n',nodeType:'llm',definitionVersion:1,status:'running',inputs:{text:'hello'},config:{temperature:0.2},startedAt:'2026-09-17T00:00:00.000Z'};
  const url=`/internal/tasks/${task.id}/runs/${run.id}/node-runs`;
  assert.equal((await app.inject({method:'POST',url,payload:record})).statusCode,401);
  const headers={'x-internal-token':'test-token'};
  const saved=await app.inject({method:'POST',url,headers,payload:record});assert.equal(saved.statusCode,200,saved.body);
  assert.equal((await app.inject({method:'POST',url,headers,payload:{...record,config:{temperature:1}}})).statusCode,409);
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:1,operations:[{type:'remove_node',id:'n'}]}});
  const final={...record,status:'succeeded',outputs:{text:'hello'},finishedAt:'2026-09-17T00:00:01.000Z'};
  assert.equal((await app.inject({method:'POST',url,headers,payload:final})).statusCode,200);
  assert.equal((await app.inject({method:'POST',url,headers,payload:final})).statusCode,200);
  const another=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',scope:'all'}})).json();
  assert.equal((await app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${another.id}/node-runs`,headers,payload:{...record,runId:another.id}})).statusCode,409);
  await app.close();const reopened=await createApp(config);
  try {const detail=(await reopened.inject({method:'GET',url:`/api/tasks/${task.id}`})).json();assert.equal(detail.nodeRuns.length,1);assert.deepEqual(detail.nodeRuns[0].outputs,{text:'hello'});} finally {await reopened.close();}
});

test('an Agent-created node keeps its execution record after a concurrent graph deletion',async t=>{
  const {app}=await fixture(t);
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'由Agent编图'}})).json();
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'添加一个节点并执行'}})).json().run;
  const headers={'x-internal-token':'test-token'};
  await app.inject({method:'POST',url:`/internal/tasks/${task.id}/actions`,headers,payload:{expectedRevision:1,operations:[{type:'add_node',node:node('new-node')}]}});
  const url=`/internal/tasks/${task.id}/runs/${run.id}/node-runs`;
  const record={id:'dynamic-node-run',runId:run.id,taskId:task.id,nodeId:'new-node',nodeType:'llm',definitionVersion:1,status:'running',inputs:{},startedAt:'2026-09-17T00:00:00.000Z'};
  assert.equal((await app.inject({method:'POST',url,headers,payload:record})).statusCode,200);
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:2,operations:[{type:'remove_node',id:'new-node'}]}});
  const completed=await app.inject({method:'POST',url,headers,payload:{...record,status:'succeeded',outputs:{text:'retained'},finishedAt:'2026-09-17T00:00:01.000Z'}});
  assert.equal(completed.statusCode,200,completed.body);
});

test('late v2 result assets require a matching saved execution after node deletion',async t=>{
  const {app}=await fixture(t);
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'保留生成结果'}})).json();
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:0,operations:[{type:'add_node',node:node('image','image.generate')}]}});
  const run=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,payload:{operation:'execute',nodeId:'image'}})).json();
  await app.store.upsertNodeRun({id:'late-result-run',runId:run.id,taskId:task.id,nodeId:'image',nodeType:'image.generate',definitionVersion:1,status:'running',inputs:{},startedAt:'2026-09-17T00:00:00.000Z'});
  await app.inject({method:'PATCH',url:`/api/tasks/${task.id}/graph`,payload:{expectedRevision:1,operations:[{type:'remove_node',id:'image'}]}});
  const upload=async(kind:string,metadata:Record<string,unknown>,taskId=task.id,nodeId='image')=>{
    const boundary='late-result';
    const filename=kind==='export'?'result.zip':'result.png';
    const mimeType=kind==='export'?'application/zip':'image/png';
    const meta={taskId,kind,filename,mimeType,nodeId,version:1,metadata};
    const payload=Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\nRESULTDATA\r\n--${boundary}--\r\n`);
    return app.inject({method:'POST',url:`/internal/tasks/${taskId}/assets`,headers:{'x-internal-token':'test-token','content-type':`multipart/form-data; boundary=${boundary}`},payload});
  };
  for(const kind of ['generated','layout','export']) {
    const result=await upload(kind,{nodeRunId:'late-result-run'});
    assert.equal(result.statusCode,200,result.body);
  }
  assert.equal((await upload('generated',{})).statusCode,404);
  assert.equal((await upload('generated',{nodeRunId:'missing'})).statusCode,404);
  assert.equal((await upload('generated',{nodeRunId:'late-result-run'},task.id,'other-node')).statusCode,404);
  assert.equal((await upload('extracted',{nodeRunId:'late-result-run'})).statusCode,404);
  const foreign=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'其他任务'}})).json();
  assert.equal((await upload('generated',{nodeRunId:'late-result-run'},foreign.id)).statusCode,404);
  assert.equal((await app.store.listAssets(task.id)).length,3);
});
