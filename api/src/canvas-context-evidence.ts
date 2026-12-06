import {isDeepStrictEqual} from 'node:util';
import type {Asset,CanvasImageView,Task,Run,WorkspaceEntry} from './contracts.js';
import {object} from './domain.js';
import {deliveryImageIdentity} from './delivery.js';
import type {Workspace} from './workspace.js';

export type Reader=Record<string,unknown>;
export function bounded(value:unknown,readWith:Reader):any{
 if(typeof value==='string'&&value.length>1200)return {preview:value.slice(0,1200),characters:value.length,partial:true,readWith};
 if(Array.isArray(value)){const items=value.slice(0,32).map(item=>bounded(item,readWith));return value.length>32?{items,total:value.length,partial:true,readWith}:items;}
 if(object(value)){const entries=Object.entries(value);const result=Object.fromEntries(entries.slice(0,64).map(([key,item])=>[key,bounded(item,readWith)]));return entries.length>64?{...result,coverage:{partial:true,totalFields:entries.length,readWith}}:result;}
 return value;
}
export function listCoverage(total:number,included:number,readWith:Reader){return {total,included,hasMore:included<total,partial:included<total,readWith};}
export function evidenceReferences(value:unknown,assets:Asset[]){
 const nodeIds=new Set<string>(),assetIds=new Set<string>(),goalIds=new Set<string>();
 const visit=(value:unknown):void=>{
  if(Array.isArray(value)){value.forEach(visit);return;}if(!object(value))return;
  if(typeof value.nodeId==='string')nodeIds.add(value.nodeId);
  if(Array.isArray(value.nodeIds))value.nodeIds.filter((id):id is string=>typeof id==='string').forEach(id=>nodeIds.add(id));
  if(typeof value.assetId==='string'){assetIds.add(value.assetId);const asset=assets.find(asset=>asset.id===value.assetId);if(asset?.nodeId)nodeIds.add(asset.nodeId);}
  if(typeof value.goalId==='string')goalIds.add(value.goalId);
  Object.values(value).forEach(visit);
 };visit(value);return {nodeIds,assetIds,goalIds};
}
export function activityEvidence(task:Task,runs:Run[],workspace:Workspace,assets:Asset[],scope:Set<string>,explicit:boolean,includeDetails:boolean){
 const watermark=workspace.events.at(-1)?.sequence??0,goalId=workspace.goal?.id;
 const goalRuns=new Set(runs.filter(run=>goalId&&run.goalId===goalId).map(run=>run.id));
 const messages=task.messages.flatMap((message,index)=>message.role==='user'&&message.runId&&goalRuns.has(message.runId)?[{message,index}]:[]);
 const messagePage=includeDetails?messages:messages.slice(-12);
 const userMessages={items:messagePage.map(({message,index})=>{
  const readWith={tool:'read_task_conversation',offset:index,limit:1};return {...message,text:includeDetails?message.text:bounded(message.text,readWith),conversationOffset:index,readWith};
 }),total:messages.length,hasMore:messagePage.length<messages.length,watermark,readWith:{tool:'read_task_conversation',offset:0,limit:100},coverage:{goalId:goalId??null,scope:'current_goal',included:messagePage.length}};
 const scopeAssetIds=new Set<string>();
 for(const node of task.graph.nodes.filter(node=>scope.has(node.id)))evidenceReferences(node.data,assets).assetIds.forEach(id=>scopeAssetIds.add(id));
 for(const [contentId,selection] of Object.entries(task.imageSelections??{})){try{if(scope.has(JSON.parse(contentId)[0]))scopeAssetIds.add(selection.current.assetId);}catch{}}
 const reverseEvents=[...workspace.events].reverse();
 const entryEvent=(entry:WorkspaceEntry)=>reverseEvents.find(event=>event.type==='workspace.entry'&&object(event.data)&&event.data.id===entry.id);
 const entries=workspace.entries.filter(entry=>{
  const refs=evidenceReferences(entry.refs,assets),recorded=entryEvent(entry);
  const inferredGoal=recorded?reverseEvents.find(event=>event.type==='goal.created'&&event.sequence<=recorded.sequence)?.goalId:undefined;
  const owner=(entry as WorkspaceEntry&{goalId?:string}).goalId??(refs.goalIds.size===1?[...refs.goalIds][0]:undefined)??inferredGoal;
  if(owner&&goalId&&owner!==goalId)return false;
  if(!explicit)return true;
  if(!refs.nodeIds.size&&!refs.assetIds.size)return true;
  return [...refs.nodeIds].some(id=>scope.has(id))||[...refs.assetIds].some(id=>scopeAssetIds.has(id));
 }).sort((a,b)=>(entryEvent(b)?.sequence??0)-(entryEvent(a)?.sequence??0));
 const entryPage=includeDetails?entries:entries.slice(0,12);
 const entryRead={tool:'read_workspace_entries',kind:'',query:'',offset:0,limit:30};
 return {userMessages,workspace:{entries:{items:entryPage.map(entry=>{
  const index=workspace.entries.findIndex(row=>row.id===entry.id),readWith={...entryRead,offset:index,limit:1};
  return {...(includeDetails?entry:bounded(entry,readWith)),readWith};
 }),total:entries.length,hasMore:entryPage.length<entries.length,watermark,readWith:entryRead,coverage:{scopeNodeIds:explicit?(includeDetails?[...scope]:[...scope].slice(0,50)):null,totalScopeNodes:scope.size,goalId:goalId??null,totalProjectEntries:workspace.entries.length,included:entryPage.length}}}};
}
export function selectedReviews(images:CanvasImageView[],assets:Asset[],workspace:Workspace,includeDetails:boolean,readWith:Reader){
 const history=[];
 for(const image of images){
  const asset=assets.find(asset=>asset.id===image.current.assetId),identity=asset&&deliveryImageIdentity(asset);if(!identity)continue;
  for(const session of workspace.deliverySessions??[])for(const review of session.reviews){
   const batch=session.batches.find(batch=>batch.id===review.batchId&&batch.images.some(member=>isDeepStrictEqual(member,identity)));if(!batch)continue;
   const results=review.results.filter(result=>batch.assignments.some(assignment=>assignment.itemId===result.itemId&&assignment.checkId===result.checkId&&assignment.outputAssetIds?.includes(identity.assetId)));
   if(!results.length)continue;
   history.push({sessionId:session.id,goalId:session.goalId,requirementsHash:session.requirementsHash,scopeHash:session.scopeHash,contentId:image.id,asset:identity,batchId:batch.id,results});
  }
 }
 const shown=includeDetails?history:history.slice(-12);
 return history.length?{status:history.some(item=>item.results.some(result=>result.verdict!=='not_checked'))?'recorded':'not_checked',applicability:'verify_current_requirements',history:shown.map(item=>includeDetails?item:bounded(item,readWith)),coverage:listCoverage(history.length,shown.length,readWith)}:{status:'not_checked'};
}
