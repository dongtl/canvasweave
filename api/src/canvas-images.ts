import type {Asset,AssetRef,CanvasImageVersion,CanvasImageView,ExecuteRequest,NodeRun,Run,Task,WorkflowNode} from './contracts.js';
import type {ImageVersionNumbers} from './workspace.js';
import {ApiError,object,now} from './domain.js';

export const contentKey=(nodeId:string,output:string,index:number)=>JSON.stringify([nodeId,output,index]);
export function assetRef(asset:Asset):AssetRef {
  return {assetId:asset.id,...(asset.version!==undefined?{version:asset.version}:{}),mimeType:asset.mimeType};
}
export function imageAsset(assets:Asset[],id:string) {
  const asset=assets.find(asset=>asset.id===id && asset.mimeType.startsWith('image/'));
  if(!asset) throw new ApiError(400,'INVALID_CANVAS_IMAGE','请选择本项目中的图片素材');
  return asset;
}
function version(asset:Asset,order:number,createdAt:string,producer?:WorkflowNode,baseAssetId?:string):CanvasImageVersion {
  return {id:asset.id,assetId:asset.id,...(asset.version!==undefined?{assetVersion:asset.version}:{}),version:order,
    origin:baseAssetId||producer?.type==='image.edit'?'edit':asset.kind==='source'?'upload':asset.kind==='layout'?'layout':asset.kind==='extracted'?'extracted':'generated',
    ...(asset.nodeId?{producerNodeId:asset.nodeId}:{}),...(baseAssetId?{baseAssetId}:{}),createdAt};
}
export function constantInput(node:WorkflowNode,assets:Map<string,Asset>):Record<string,unknown>|undefined {
  if(node.type!=='input'||node.definitionVersion&&node.definitionVersion!==1)return;
  const inputs=node.data.inputsValues??{};
  if(Object.values(inputs).some(input=>input.type!=='constant'))return;
  const ids=node.data.config?.assetIds??[];
  if(!Array.isArray(ids)||ids.some(id=>!assets.has(id)))return;
  return {text:'',files:ids.map(id=>assetRef(assets.get(id)!)),data:{},...Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,v.content]))};
}
export interface CanvasState {
  task:Task; assets:Asset[]; records:NodeRun[]; images:CanvasImageView[];
  effective:NonNullable<ExecuteRequest['reuseOutputs']>; latest:Map<string,NodeRun>;
  arraySlots:Set<string>; semanticStale?:Set<string>; captured?:Map<string,Task['graph']>;
}
export function canvasState(task:Task,assets:Asset[],records:NodeRun[],runs:Run[],numbers:ImageVersionNumbers={}):CanvasState {
  const byAsset=new Map(assets.filter(a=>a.taskId===task.id).map(a=>[a.id,a]));
  const nodes=new Map(task.graph.nodes.map(n=>[n.id,n]));
  const byRun=new Map(runs.map(r=>[r.id,r]));
  const views=new Map<string,CanvasImageView>();
  const effective:CanvasState['effective']=Object.create(null);
  const arraySlots=new Set<string>();
  const latest=new Map<string,NodeRun>();
  const recordOrder=new Map(records.map((record,index)=>[record,index]));
  const firstSeen=new WeakMap<CanvasImageVersion,number>();
  function observe(node:WorkflowNode,outputs:Record<string,unknown>,time:string,order=records.length) {
    effective[node.id]=structuredClone(outputs);
    for(const [output,value] of Object.entries(outputs)) {
      (Array.isArray(value)?value:[value]).forEach((v,index)=>{
        const asset=object(v)&&typeof v.assetId==='string'?byAsset.get(v.assetId):undefined;
        if(!asset?.mimeType.startsWith('image/'))return;
        const id=contentKey(node.id,output,index);
        if(Array.isArray(value))arraySlots.add(id);else arraySlots.delete(id);
        const versions=views.get(id)?.versions??structuredClone(task.imageSelections?.[id]?.history??[]);
        let current=versions.find(v=>v.assetId===asset.id);
        if(!current){current=version(asset,versions.length+1,time,nodes.get(asset.nodeId??''));versions.push(current);firstSeen.set(current,order);}
        views.set(id,{id,nodeId:node.id,output,index,label:node.data.label,current,versions,candidateCount:0,pendingNodeIds:[]});
      });
    }
  }
  for(const record of records) {
    const node=nodes.get(record.nodeId);
    latest.set(record.nodeId,record);
    if(node&&node.data.canvasRole!=='candidate'&&record.status==='succeeded'&&record.outputs)
      observe(node,record.outputs,record.finishedAt??record.startedAt,recordOrder.get(record));
  }
  for(const node of nodes.values()){
    const outputs=constantInput(node,byAsset);
    if(outputs)observe(node,outputs,task.updatedAt);
    if(node.type==='condition'&&node.data.inputsValues?.value?.type==='constant'&&typeof node.data.inputsValues.value.content==='boolean')
      effective[node.id]={value:node.data.inputsValues.value.content};
  }
  for(const view of views.values()) {
    const stored=task.imageSelections?.[view.id];
    const current=stored && view.versions.find(v=>v.assetId===stored.current.assetId);
    if(current)view.current=current;
    const output=effective[view.nodeId]?.[view.output];
    const original=Array.isArray(output)?output[view.index]:view.index===0?output:undefined;
    // Output shapes can shrink when a producer is reconfigured. A vanished slot is history only.
    if(!object(original)||typeof original.assetId!=='string'||!byAsset.get(original.assetId)?.mimeType.startsWith('image/')) {
      views.delete(view.id);continue;
    }
    if(current && current.assetId!==original.assetId) {
      const ref=assetRef(byAsset.get(current.assetId)!);
      if(Array.isArray(output))output[view.index]=ref;
      else effective[view.nodeId][view.output]=ref;
    }
  }
  for(const record of records) {
    const run=byRun.get(record.runId),action=run?.canvasAction;
    if(record.status!=='succeeded'||action?.kind!=='edit'||!action.contentId||!run?.targetNodeIds?.includes(record.nodeId))continue;
    const view=views.get(action.contentId);
    if(!view||!Array.isArray(record.outputs?.images))continue;
    for(const value of record.outputs.images) {
      const asset=object(value)&&typeof value.assetId==='string'?byAsset.get(value.assetId):undefined;
      if(!asset?.mimeType.startsWith('image/')||asset.nodeId!==record.nodeId||view.versions.some(v=>v.assetId===asset.id))continue;
      const item={...version(asset,view.versions.length+1,record.finishedAt??record.startedAt,nodes.get(record.nodeId),action.baseAssetId),candidate:true};
      view.versions.push(item);firstSeen.set(item,recordOrder.get(record)!);
    }
  }
  // A restored, previously produced output can represent this slot again. Its original execution stays immutable.
  for(const [nodeId,recent] of latest){
    if(recent.status!=='succeeded')continue;
    const selected=[...views.values()].filter(v=>v.nodeId===nodeId&&task.imageSelections?.[v.id]&&task.imageSelections[v.id].selectionRevision===0);
    if(!selected.length)continue;
    const match=[...records].reverse().find(r=>r.nodeId===nodeId&&r.status==='succeeded'&&selected.every(v=>{
      const output=r.outputs?.[v.output];const ref=Array.isArray(output)?output[v.index]:output;
      return object(ref)&&ref.assetId===v.current.assetId;
    }));
    if(match&&match.id!==recent.id){
      latest.set(nodeId,match);
      const restored=structuredClone(match.outputs!);
      for(const v of views.values()){
        if(v.nodeId!==nodeId||!task.imageSelections?.[v.id])continue;
        const asset=byAsset.get(v.current.assetId);if(!asset)continue;
        if(Array.isArray(restored[v.output]))(restored[v.output] as unknown[])[v.index]=assetRef(asset);
        else if(v.index===0)restored[v.output]=assetRef(asset);
      }
      effective[nodeId]=restored;
    }
  }
  for(const view of views.values()){
    // Legacy saved histories already allocated public numbers. New records append in registration order.
    const allocated=new Map((numbers[view.id]??[]).map(v=>[v.assetId,v.version]));
    for(const saved of task.imageSelections?.[view.id]?.history??[])allocated.set(saved.assetId,saved.version);
    if(!allocated.size)allocated.set(view.versions[0].assetId,1);
    let last=Math.max(...allocated.values());
    // Before the allocation register existed, terminal time plus saved execution order is the available chronology.
    const chronological=[...view.versions].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||(firstSeen.get(a)??0)-(firstSeen.get(b)??0));
    for(const item of chronological)item.version=allocated.get(item.assetId)??++last;
    view.versions.sort((a,b)=>a.version-b.version);
    view.candidateCount=view.versions.filter(v=>v.candidate).length;
  }
  return {task,assets,records,images:[...views.values()],effective,latest,arraySlots};
}
export function imageView(state:CanvasState,id:string):CanvasImageView {
  const view=state.images.find(item=>item.id===id);
  if(!view)throw new ApiError(404,'CANVAS_IMAGE_NOT_FOUND','找不到这个画布图片位置');
  return view;
}
export function withSelection(task:Task,view:CanvasImageView,asset:Asset,assets:Asset[],explicit:boolean):Task {
  const stamp=now(),previous=task.imageSelections?.[view.id];
  const history=structuredClone(view.versions);
  const selected=history.find(v=>v.assetId===asset.id);
  if(selected)delete selected.candidate;
  else history.push(version(asset,Math.max(0,...history.map(v=>v.version))+1,stamp,task.graph.nodes.find(n=>n.id===asset.nodeId)));
  const baseline=previous?.baseline??assetRef(imageAsset(assets,view.versions[0].assetId));
  return {...task,revision:task.revision+1,updatedAt:stamp,imageSelections:{...task.imageSelections,[view.id]:{
    baseline,current:assetRef(asset),history,selectionRevision:explicit?task.revision+1:previous?.selectionRevision??0
  }}};
}

