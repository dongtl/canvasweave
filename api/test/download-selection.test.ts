import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasState,contentKey,withSelection} from '../src/canvas-images.js';
import {downloadResults} from '../src/download-selection.js';
import type {Asset,NodeRun,Run,Task,WorkflowNode} from '../src/contracts.js';

const stamp='2026-12-07T00:00:00.000Z';
const position=contentKey('out','images',0);
function fixture(){
 const node=(id:string,type:string,canvasRole?:'candidate'):WorkflowNode=>({id,type,position:{x:0,y:0},data:{label:id,...(canvasRole?{canvasRole}:{})}});
 const task:Task={id:'task',title:'Forwarded source',requirement:'',messages:[],revision:0,createdAt:stamp,updatedAt:stamp,
  graph:{schemaVersion:2,nodes:[node('out','output'),node('edit','image.edit','candidate')],edges:[]}};
 const asset=(id:string,kind:Asset['kind'],nodeId?:string):Asset=>({id,taskId:task.id,kind,nodeId,version:1,filename:id+'.png',mimeType:'image/png',url:'/api/assets/'+id+'/file',metadata:{},createdAt:stamp});
 const assets=[asset('source','source'),asset('candidate','generated','edit'),asset('replacement','source')];
 const record=(nodeId:string,runId:string,assetId:string):NodeRun=>({id:runId+'-'+nodeId,taskId:task.id,runId,nodeId,nodeType:nodeId==='edit'?'image.edit':'output',definitionVersion:1,status:'succeeded',inputs:{},outputs:{images:[{assetId}]},startedAt:stamp,finishedAt:stamp});
 const nodeRuns=[record('out','base','source'),record('edit','edit-run','candidate')];
 const runs:Run[]=[{id:'base',taskId:task.id,operation:'execute',status:'succeeded',inputRevision:0,createdAt:stamp,updatedAt:stamp},
  {id:'edit-run',taskId:task.id,operation:'execute',status:'succeeded',inputRevision:0,createdAt:stamp,updatedAt:stamp,
   targetNodeIds:['edit'],canvasAction:{kind:'edit',contentId:position,baseAssetId:'source'}}];
 const snapshot=(currentTask=task)=>({task:currentTask,assets,nodeRuns,canvasImages:canvasState(currentTask,assets,nodeRuns,runs).images});
 return {task,assets,nodeRuns,runs,snapshot};
}

test('an unadopted edit candidate does not turn a forwarded original source into an all-results download',()=>{
 const f=fixture(),snapshot=f.snapshot();
 assert.equal(snapshot.canvasImages[0].current.assetId,'source');
 assert.equal(snapshot.canvasImages[0].versions.find(version=>version.assetId==='candidate')?.candidate,true);
 assert.deepEqual(downloadResults(snapshot),[]);
 const saved=withSelection(f.task,snapshot.canvasImages[0],f.assets[0],f.assets,true);
 assert.equal(saved.imageSelections?.[position].history.find(version=>version.assetId==='candidate')?.candidate,true);
 assert.deepEqual(downloadResults(f.snapshot(saved)),[]);
});

test('a currently adopted edit is downloadable even if its displayed candidate flag remains set',()=>{
 const f=fixture(),snapshot=f.snapshot(),image=snapshot.canvasImages[0];
 image.current=image.versions.find(version=>version.assetId==='candidate')!;
 assert.equal(image.current.candidate,true);
 assert.deepEqual(downloadResults(snapshot),[{assetId:'candidate',version:1,contentId:position}]);
});

test('adopting an edit and later replacing it with an upload preserves the result position',()=>{
 const f=fixture(),first=f.snapshot().canvasImages[0];
 const adopted=withSelection(f.task,first,f.assets[1],f.assets,true);
 const adoptedSnapshot=f.snapshot(adopted);
 assert.deepEqual(downloadResults(adoptedSnapshot),[{assetId:'candidate',version:1,contentId:position}]);
 const replaced=withSelection(adopted,adoptedSnapshot.canvasImages[0],f.assets[2],f.assets,true);
 assert.equal(replaced.imageSelections?.[position].history.find(version=>version.assetId==='candidate')?.candidate,undefined);
 assert.deepEqual(downloadResults(f.snapshot(replaced)),[{assetId:'replacement',version:1,contentId:position}]);
});

test('canonical adopted history remains result evidence when a read model still marks that historical edit as a candidate',()=>{
 const f=fixture(),first=f.snapshot().canvasImages[0];
 const adopted=withSelection(f.task,first,f.assets[1],f.assets,true);
 const replaced=withSelection(adopted,f.snapshot(adopted).canvasImages[0],f.assets[2],f.assets,true);
 const snapshot=f.snapshot(replaced);
 snapshot.canvasImages[0].versions.find(version=>version.assetId==='candidate')!.candidate=true;
 assert.deepEqual(downloadResults(snapshot),[{assetId:'replacement',version:1,contentId:position}]);
});
