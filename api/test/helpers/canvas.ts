import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp,type AppConfig} from '../../src/app.js';
import {LocalFileStore} from '../../src/files.js';
import type {Asset,NodeRun,Task,WorkflowNode} from '../../src/contracts.js';

export const slot=JSON.stringify(['src','images',0]);
export const node=(id:string,type:string,inputsValues:WorkflowNode['data']['inputsValues']={}):WorkflowNode=>({
 id,type,position:{x:0,y:0},definitionVersion:1,data:{label:id,inputsValues}
});
export async function canvasFixture(t:TestContext,options:AppConfig={}) {
 const root=await mkdtemp(join(tmpdir(),'canvas-api-'));
 const files=new LocalFileStore(join(root,'files'));
 const app=await createApp({databasePath:join(root,'db'),fileStore:files,workerEnabled:false,internalToken:'canvas-test-token',...options});
 t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
 const stamp='2026-01-01T00:00:00.000Z';
 const ref=(assetId:string,version?:number)=>({assetId,...(version?{version}:{}),mimeType:'image/png'});
 const task:Task={id:'project',title:'测试',requirement:'',messages:[],revision:0,createdAt:stamp,updatedAt:stamp,graph:{schemaVersion:2,nodes:[
  node('src','image.generate'),node('grid','image.grid',{images:{type:'constant',content:[ref('one',7),ref('two',8)]}}),
  node('final','output',{value:{type:'ref',content:['grid','images']}}),
  node('other','output',{value:{type:'ref',content:['src','images','1']}}),
 ],edges:[{sourceNodeID:'src',targetNodeID:'grid'},{sourceNodeID:'grid',targetNodeID:'final'},{sourceNodeID:'src',targetNodeID:'other'}]}};
 await app.store.createTask(task);
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmS8AAAAASUVORK5CYII=','base64');
 async function asset(id:string,kind:Asset['kind']='source',nodeId?:string,version?:number,mimeType='image/png') {
  await files.save(id,png);
  await app.store.insertAsset({id,taskId:task.id,kind,nodeId,version,filename:id+'.png',mimeType,url:'/api/assets/'+id+'/file',metadata:{storage:files.location(id,png)},createdAt:stamp});
 }
 await asset('one','generated','src',7);await asset('two','generated','src',8);await asset('grid-old','layout','grid',1);
 await asset('replacement');await asset('document','source',undefined,undefined,'application/pdf');
 await app.store.createRun({id:'initial',taskId:task.id,operation:'execute',status:'queued',inputRevision:0,createdAt:stamp,updatedAt:stamp});
 const record=async(runId:string,nodeId:string,nodeType:string,inputs:Record<string,unknown>,outputs:Record<string,unknown>,status:NodeRun['status']='succeeded',imageInputs?:Record<string,any>)=>{
  const startedAt=runId==='initial'?stamp:new Date().toISOString();
  return app.store.upsertNodeRun({id:runId+'-'+nodeId,runId,taskId:task.id,nodeId,nodeType,definitionVersion:1,inputs,outputs,status,startedAt,finishedAt:startedAt,...(imageInputs?{imageInputs}:{})});
 };
 await record('initial','src','image.generate',{}, {images:[ref('one',7),ref('two',8)],description:'keep'});
 await record('initial','grid','image.grid',{images:[ref('one',7),ref('two',8)]},{images:[ref('grid-old',1)]});
 await record('initial','final','output',{value:[ref('grid-old',1)]},{value:'done'});
 await record('initial','other','output',{value:ref('two',8)},{value:'two'});
 const base='/api/tasks/project';
 const call=async(method:'GET'|'POST',path:string,payload?:any,status=200)=>{
  const result=await app.inject({method,url:base+path,...(payload?{payload}:{})});
  assert.equal(result.statusCode,status,result.body);return result.json();
 };
 const select=(assetId:string,current='one',revision=0,key='select')=>call('POST','/canvas-images/'+encodeURIComponent(slot)+'/select',{assetId,expectedCurrentAssetId:current,expectedRevision:revision,requestId:key});
 const plan=async()=>(await call('GET','/canvas-updates?contentId='+encodeURIComponent(slot))).plan;
 return {app,task,asset,record,call,select,plan,png,ref,files,databasePath:join(root,'db')};
}

