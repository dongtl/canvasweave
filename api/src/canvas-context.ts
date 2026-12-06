import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {ActivityIssue,Asset,AssetRef,CanvasRelationship,NodeRun,Run,Task,TaskEvent} from './contracts.js';
import {ApiError,object,templateSelectors} from './domain.js';
import {event,type Workspace} from './workspace.js';
import type {readCanvas} from './node-records.js';
import {activityEvidence,bounded as compact,evidenceReferences,listCoverage,selectedReviews} from './canvas-context-evidence.js';

export interface CanvasActor {kind:'human'|'assistant'|'system';runId?:string}
export interface CanvasChange {entity:string;id:string;path?:string;before?:unknown;after?:unknown}
export interface CanvasContextQuery {nodeIds?:string[];afterSequence:number;nodeLimit:number;includeDetails?:boolean}
export interface CanvasChangesQuery {afterSequence:number;throughSequence?:number;nodeId?:string;limit:number}

function integer(value:unknown,fallback:number,max=Number.MAX_SAFE_INTEGER){
 if(value===undefined)return fallback;
 if(typeof value!=='string'||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)>max)throw new ApiError(400,'INVALID_QUERY','Invalid nonnegative integer');
 return Number(value);
}
export function contextQuery(query:Record<string,unknown>):CanvasContextQuery {
 let nodeIds:string[]|undefined;
 if(query.nodeIds!==undefined){
  try{if(typeof query.nodeIds!=='string')throw Error();nodeIds=JSON.parse(query.nodeIds);if(!Array.isArray(nodeIds)||nodeIds.length>100||nodeIds.some(id=>typeof id!=='string'||!id.trim()||id.length>128))throw Error();}
  catch{throw new ApiError(400,'INVALID_QUERY','nodeIds must be a JSON array of node IDs');}
 }
 const nodeLimit=integer(query.nodeLimit,25,50);if(nodeLimit<1)throw new ApiError(400,'INVALID_QUERY','nodeLimit must be 1..50');
 if(query.includeDetails!==undefined&&!['true','false'].includes(query.includeDetails as string))throw new ApiError(400,'INVALID_QUERY','includeDetails must be true or false');
 return {nodeIds,afterSequence:integer(query.afterSequence,0),nodeLimit,includeDetails:query.includeDetails==='true'};
}
export function changesQuery(query:Record<string,unknown>):CanvasChangesQuery {
 const afterSequence=integer(query.afterSequence,0),throughSequence=query.throughSequence===undefined?undefined:integer(query.throughSequence,0),limit=integer(query.limit,20,100);
 if(limit<1||throughSequence!==undefined&&throughSequence<afterSequence||query.nodeId!==undefined&&(typeof query.nodeId!=='string'||!query.nodeId.trim()||query.nodeId.length>128))throw new ApiError(400,'INVALID_QUERY','Invalid changes scope');
 return {afterSequence,throughSequence,limit,nodeId:query.nodeId as string|undefined};
}

/** Full values remain in the event log; only the current model projection is bounded. */
function diff(old:Task,next:Task,selectionBefore:Record<string,AssetRef>={}){
 const semantic:CanvasChange[]=[],layout:CanvasChange[]=[];
 const before=new Map(old.graph.nodes.map(node=>[node.id,node])),after=new Map(next.graph.nodes.map(node=>[node.id,node]));
 for(const id of new Set([...before.keys(),...after.keys()])){
  const a=before.get(id),b=after.get(id);
  if(!a||!b){semantic.push({entity:'node',id,...(a?{before:a}:{}),...(b?{after:b}:{})});continue;}
  for(const key of ['type','definitionVersion'] as const)if(!isDeepStrictEqual(a[key],b[key]))semantic.push({entity:'node',id,path:'/'+key,before:a[key],after:b[key]});
  for(const key of new Set([...Object.keys(a.data),...Object.keys(b.data)]))if(!isDeepStrictEqual(a.data[key],b.data[key]))semantic.push({entity:'node',id,path:'/data/'+key,before:a.data[key],after:b.data[key]});
  if(!isDeepStrictEqual(a.position,b.position))layout.push({entity:'node',id,path:'/position',before:a.position,after:b.position});
 }
 if(!isDeepStrictEqual(old.graph.edges,next.graph.edges))semantic.push({entity:'relationships',id:old.id,path:'/graph/edges',before:old.graph.edges,after:next.graph.edges});
 if(old.graph.schemaVersion!==next.graph.schemaVersion)semantic.push({entity:'project',id:old.id,path:'/graph/schemaVersion',before:old.graph.schemaVersion,after:next.graph.schemaVersion});
 for(const id of new Set([...Object.keys(old.imageSelections??{}),...Object.keys(next.imageSelections??{})])){
  const a=old.imageSelections?.[id],b=next.imageSelections?.[id];
  if(!isDeepStrictEqual(a?.current,b?.current)||a?.selectionRevision!==b?.selectionRevision)semantic.push({entity:'imageSelection',id,path:'/current',before:a?.current??selectionBefore[id],after:b?.current});
 }
 // Creation/removal also changes the layout index, matching the existing layout revision.
 for(const id of new Set([...before.keys(),...after.keys()]))if(!before.has(id)||!after.has(id))layout.push({entity:'node',id,path:'/position',before:before.get(id)?.position,after:after.get(id)?.position});
 return {semantic,layout};
}
export function recordCanvasChanges(workspace:Workspace,old:Task,next:Task,reason:string,actor:CanvasActor,commandId?:string,selectionBefore?:Record<string,AssetRef>){
 const changes=diff(old,next,selectionBefore);
 const affected=(rows:CanvasChange[])=>{
  const ids=new Set<string>(rows.flatMap(row=>row.entity==='node'?[row.id]:row.entity==='imageSelection'?(()=>{try{return [JSON.parse(row.id)[0]];}catch{return [];}})():row.entity==='relationships'?[...(row.before as any[]??[]),...(row.after as any[]??[])].flatMap(edge=>[edge.sourceNodeID,edge.targetNodeID]):[]));
  const edges=[...old.graph.edges,...next.graph.edges];
  let changed=true;while(changed){changed=false;for(const edge of edges)if(ids.has(edge.sourceNodeID)&&!ids.has(edge.targetNodeID)){ids.add(edge.targetNodeID);changed=true;}}
  return [...ids];
 };
 for(const [type,rows] of [['canvas.changed',changes.semantic],['canvas.layout_changed',changes.layout]] as const)if(rows.length)event(workspace,old.id,type,{actor,reason,changes:rows,affectedNodeIds:affected(rows),semanticRevision:workspace.semanticRevision,layoutRevision:workspace.layoutRevision,runSubmitted:false},{...(actor.runId?{runId:actor.runId}:{}),...(workspace.goal?{goalId:workspace.goal.id}:{}),...(commandId?{commandId}:{})});
}

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
export function canvasRelationships(task:Task,assets:Asset[]):CanvasRelationship[]{
 const relationships:CanvasRelationship[]=task.graph.edges.map(edge=>({id:edge.id??'execution:'+hash(edge),kind:'execution',sourceNodeID:edge.sourceNodeID,targetNodeID:edge.targetNodeID,readOnly:false}));
 const owned=new Map(assets.map(asset=>[asset.id,asset]));
 for(const node of task.graph.nodes)for(const [inputName,binding] of [...Object.entries(node.data.inputsValues??{}),...Object.entries(node.data.config??{}).map(([key,value])=>['config.'+key,{type:'config',content:value}] as const)]){
  const sources=new Map<string,AssetRef[]>();
  const add=(id:string,ref?:AssetRef)=>{if(id===node.id)return;const refs=sources.get(id)??[];if(ref&&!refs.some(r=>isDeepStrictEqual(r,ref)))refs.push(ref);sources.set(id,refs);};
  const assetsIn=(value:unknown):void=>{
   if(Array.isArray(value)){value.forEach(assetsIn);return;}if(!object(value))return;
   if(typeof value.assetId==='string'){const asset=owned.get(value.assetId);if(asset?.nodeId)add(asset.nodeId,{assetId:asset.id,...(typeof value.version==='number'?{version:value.version}:{}),...(asset.mimeType?{mimeType:asset.mimeType}:{})});return;}
   Object.values(value).forEach(assetsIn);
  };
  const templatesIn=(value:unknown):void=>{if(typeof value==='string')templateSelectors(value).forEach(selector=>add(selector[0]));else if(Array.isArray(value))value.forEach(templatesIn);else if(object(value))Object.values(value).forEach(templatesIn);};
  const scan=(value:unknown):void=>{if(!object(value))return;if(value.type==='constant')assetsIn(value.content);else if(value.type==='ref'&&Array.isArray(value.content)&&typeof value.content[0]==='string')add(value.content[0]);else if(value.type==='collection'&&Array.isArray(value.content))value.content.forEach(scan);else if(value.type==='template'||value.type==='config')templatesIn(value.content);};scan(binding);
  for(const [sourceNodeID,assetRefs] of sources)relationships.push({id:'source:'+hash([sourceNodeID,node.id,inputName]),kind:'source',sourceNodeID,targetNodeID:node.id,inputName,...(assetRefs.length?{assetRefs}:{}),readOnly:true});
 }
 return relationships;
}

export function canvasScope(relationships:CanvasRelationship[],requested:string[]){
 const ids=new Set(requested);let changed=true;
 while(changed){changed=false;for(const relation of relationships)if(ids.has(relation.targetNodeID)&&!ids.has(relation.sourceNodeID)){ids.add(relation.sourceNodeID);changed=true;}}
 for(const relation of relationships)if(requested.includes(relation.sourceNodeID))ids.add(relation.targetNodeID);
 return ids;
}
function importantControl(event:TaskEvent){return event.type==='goal.stopped'||event.type==='agent_task.cancel'||event.type==='run.unknown'||event.type.startsWith('run.')&&object(event.data)&&event.data.cancelRequested===true;}
function semanticEvents(workspace:Workspace,scope?:Set<string>){
 return workspace.events.flatMap(event=>{
  if(event.type!=='canvas.changed')return [];
  if(!scope)return [event];
  const data=event.data as {changes:CanvasChange[];affectedNodeIds?:string[]},changes=data.changes.flatMap(change=>{
   if(change.entity==='node')return scope.has(change.id)?[change]:[];
   if(change.entity==='imageSelection'){try{return scope.has(JSON.parse(change.id)[0])?[change]:[];}catch{return [];}}
   if(change.entity==='relationships'){
    const beforeAll=Array.isArray(change.before)?change.before:[],afterAll=Array.isArray(change.after)?change.after:[];
    const related=(values:any[],opposite:any[])=>values.filter(edge=>!opposite.some(other=>isDeepStrictEqual(other,edge))&&object(edge)&&(scope.has(String(edge.sourceNodeID))||scope.has(String(edge.targetNodeID))));
    const before=related(beforeAll,afterAll),after=related(afterAll,beforeAll);return !before.length&&!after.length?[]:[{...change,before,after}];
   }
   return change.entity==='project'?[change]:[];
  });
  return changes.length?[{...event,data:{...data,changes,affectedNodeIds:(data.affectedNodeIds??[]).filter(id=>scope.has(id)),coverage:{filtered:true,originalChangeCount:data.changes.length,includedChangeCount:changes.length}}}]:[];
 });
}
export function canvasChanges(workspace:Workspace,query:CanvasChangesQuery,scope?:Set<string>){
 const currentSequence=workspace.events.at(-1)?.sequence??0;
 if(query.throughSequence!==undefined&&query.throughSequence>currentSequence)throw new ApiError(400,'INVALID_QUERY','Requested watermark is ahead of current history');
 const watermark=query.throughSequence??currentSequence;
 const semantic=semanticEvents(workspace,scope??(query.nodeId?new Set([query.nodeId]):undefined));
 const controls=workspace.events.filter(importantControl);
 const submissions=workspace.events.filter(event=>/^canvas\.(edit|update|operation|retry)$/.test(event.type)&&object(event.data)&&event.data.runSubmitted===true&&(!scope||(Array.isArray(event.data.targetNodeIds)&&event.data.targetNodeIds.some(id=>scope.has(String(id))))));
 const scoped=[...semantic,...controls,...submissions].filter(event=>event.sequence<=watermark).sort((a,b)=>a.sequence-b.sequence);
 const pending=scoped.filter(event=>event.sequence>query.afterSequence),events=pending.slice(0,query.limit),hasMore=pending.length>events.length;
 return {events,watermark,currentSequence,total:scoped.length,remaining:pending.length-events.length,hasMore,nextSequence:hasMore?events.at(-1)!.sequence:watermark,scope:{nodeId:query.nodeId??null,nodeIds:scope?[...scope]:query.nodeId?[query.nodeId]:null,eventTypes:['canvas.changed','goal.stopped','agent_task.cancel','run.unknown','cancelled runs','canvas run admissions'],globalControlsIncluded:true,afterSequence:query.afterSequence,throughSequence:watermark},coverage:{filtered:!!scope,totalProjectEvents:workspace.events.length,totalScopedEvents:scoped.length}};
}

function bounded(value:unknown,nodeId:string,path='',reader?:Record<string,unknown>):unknown{
 return compact(value,reader??{tool:'get_node',node_id:nodeId});
}
function semanticSummary(workspace:Workspace,afterSequence:number,includeDetails:boolean,scope?:Set<string>){
 const events=semanticEvents(workspace,scope).filter(event=>event.sequence>afterSequence);
 const groups=new Map<string,CanvasChange&{count:number;firstSequence:number;latestSequence:number;actor?:unknown;reason?:unknown}>();
 let totalChanges=0;
 for(const event of events){
  const data=event.data as {changes?:CanvasChange[];actor?:unknown;reason?:unknown};
  for(const change of data.changes??[]){
   totalChanges++;const key=JSON.stringify([change.entity,change.id,change.path??'']),previous=groups.get(key);
   groups.set(key,{...change,before:previous?previous.before:change.before,count:(previous?.count??0)+1,firstSequence:previous?.firstSequence??event.sequence,latestSequence:event.sequence,actor:data.actor,reason:data.reason});
  }
 }
 const sorted=[...groups.values()].sort((a,b)=>b.latestSequence-a.latestSequence||b.firstSequence-a.firstSequence);
 const included=includeDetails?sorted:sorted.slice(0,25);
 return {afterSequence,throughSequence:workspace.events.at(-1)?.sequence??0,totalEvents:events.length,totalChanges,
  coverage:{partial:included.length<sorted.length,totalGroups:sorted.length,includedGroups:included.length,intervalScannedCompletely:true,grouping:'entity,id,path; first before and latest after; intermediate values remain in events'},
  items:included.map(item=>{const readWith={tool:'read_canvas_changes',after_sequence:item.firstSequence-1,through_sequence:item.latestSequence,limit:100};return {...(includeDetails?item:bounded(item,'','',readWith) as typeof item),readWith};})};
}
function selectedFreshness(nodeId:string,state:Awaited<ReturnType<typeof readCanvas>>,latest:NodeRun|undefined){
 const contains=(value:unknown,assetId:string,assetVersion?:number):boolean=>Array.isArray(value)?value.some(item=>contains(item,assetId,assetVersion)):object(value)?(value.assetId===assetId&&(assetVersion===undefined||value.version===undefined||value.version===assetVersion))||Object.values(value).some(item=>contains(item,assetId,assetVersion)):false;
 const selections=state.images.filter(image=>image.nodeId===nodeId).map(image=>{
  const asset=state.assets.find(asset=>asset.id===image.current.assetId);
  const producer=[...state.records].reverse().find(record=>record.nodeId===nodeId&&record.status==='succeeded'&&contains(record.outputs,image.current.assetId,asset?.version));
  return {contentId:image.id,assetId:image.current.assetId,...(asset?.version!==undefined?{assetVersion:asset.version}:{}),
   status:producer?(producer.stale?'stale':'current'):'unknown',reason:producer?(producer.stale?'selected_output_inputs_changed':'selected_output_matches_current_inputs'):'selected_output_has_no_matching_execution',
   ...(producer?{producerRecordId:producer.id,producerRunId:producer.runId}:{})};
 });
 const statuses=new Set(selections.map(selection=>selection.status));
 const status=selections.length?(statuses.size===1?selections[0].status:'partial'):(latest?.status==='succeeded'?(latest.stale?'stale':'current'):'unknown');
 return {status,selections,pendingNodeIds:[...new Set(state.images.filter(image=>image.nodeId===nodeId).flatMap(image=>image.pendingNodeIds))]};
}
export function canvasContext(task:Task,state:Awaited<ReturnType<typeof readCanvas>>,workspace:Workspace,query:CanvasContextQuery,diagnostics:ActivityIssue[]){
 const relationships=canvasRelationships(task,state.assets),allIds=new Set(task.graph.nodes.map(node=>node.id)),requested=query.nodeIds??[];
 const scope=requested.length?canvasScope(relationships,requested):undefined;
 const changedIds=workspace.events.filter(event=>event.type==='canvas.changed').reverse().flatMap(event=>((event.data as any)?.changes??[]).flatMap((change:CanvasChange)=>change.entity==='node'?[change.id]:change.entity==='imageSelection'?(()=>{try{return [JSON.parse(change.id)[0]];}catch{return [];}})():[]));
 const runIds=state.runs.filter(run=>['queued','running','unknown'].includes(run.status)||run.dispatchUnconfirmed).flatMap(run=>[...(run.nodeId?[run.nodeId]:[]),...(run.targetNodeIds??[]),...(run.imageNodeIds??[])]);
 const planIds=(workspace.goal?.plan??[]).flatMap(step=>object(step)&&Array.isArray(step.nodeIds)?step.nodeIds.filter((id:unknown)=>typeof id==='string'):[]);
 const focus=requested.length?[...requested,...scope!]:[...new Set([...changedIds,...runIds,...planIds])].filter(id=>allIds.has(id));
 const neighbors=relationships.filter(r=>focus.includes(r.sourceNodeID)||focus.includes(r.targetNodeID)).flatMap(r=>[r.sourceNodeID,r.targetNodeID]);
 const ordered=[...new Set([...focus,...(requested.length?[]:neighbors),...(requested.length?[]:task.graph.nodes.map(n=>n.id))])].filter(id=>allIds.has(id));
 const includedNodeIds=ordered.slice(0,query.nodeLimit),included=new Set(includedNodeIds);
 const recordsByNode=new Map<string,NodeRun[]>();for(const record of state.records){const rows=recordsByNode.get(record.nodeId)??[];rows.push(record);recordsByNode.set(record.nodeId,rows);}
 const related=scope??allIds;
 const criticalRuns=state.runs.filter(run=>['queued','running','unknown'].includes(run.status)||run.dispatchUnconfirmed||run.cancelRequestedAt);
 const runs=state.runs.filter(run=>criticalRuns.includes(run)||!!workspace.goal&&run.goalId===workspace.goal.id||run.nodeId&&related.has(run.nodeId)||(run.targetNodeIds??[]).some(id=>related.has(id)));
 const page=canvasChanges(workspace,{afterSequence:query.afterSequence,limit:20},scope);
 const detailsRead={tool:'read_canvas_context',include_details:true,node_limit:query.nodeLimit,...(query.nodeIds?{node_ids:query.nodeIds}:{})};
 const project=(value:unknown)=>query.includeDetails?value:bounded(value,'','',detailsRead);
 const diagnosticPage=query.includeDetails?diagnostics:diagnostics.slice(-12);
 const scopeIds=scope?[...scope]:undefined,shownScope=query.includeDetails?scopeIds:scopeIds?.slice(0,50);
 const changes={...page,scope:{...page.scope,nodeIds:shownScope??null,nodeCoverage:scopeIds?listCoverage(scopeIds.length,shownScope!.length,detailsRead):null},events:page.events.map(event=>({...event,data:query.includeDetails?event.data:bounded(event.data,'','',{tool:'read_canvas_changes',after_sequence:event.sequence-1,through_sequence:event.sequence,limit:1})})),summary:semanticSummary(workspace,query.afterSequence,!!query.includeDetails,scope)};
 const controlRuns=runs.map(run=>Object.fromEntries(['id','operation','status','inputRevision','nodeId','scope','targetNodeIds','imageNodeIds','goalId','parentRunId','agentTaskId','cancelRequestedAt','dispatchUnconfirmed','failure','error','canvasAction','createdAt','updatedAt'].filter(key=>Object.hasOwn(run,key)).map(key=>[key,(run as any)[key]])));
 const runPage=query.includeDetails?controlRuns:controlRuns.slice(-20);
 const candidates=workspace.agentTasks.filter(member=>workspace.goal&&member.goalId===workspace.goal.id);
 const relevantMembers=new Set(candidates.filter(member=>!scope||member.inputRefs.some(ref=>related.has(ref)||state.assets.some(asset=>asset.id===ref&&!!asset.nodeId&&related.has(asset.nodeId)))).map(member=>member.id));
 let expanded=true;while(expanded){expanded=false;for(const member of candidates)if(relevantMembers.has(member.id))for(const dependency of member.dependsOn)if(!relevantMembers.has(dependency)&&candidates.some(member=>member.id===dependency)){relevantMembers.add(dependency);expanded=true;}}
 const members=candidates.filter(member=>relevantMembers.has(member.id)),memberPage=query.includeDetails?members:members.slice(-20);
 const history=workspace.events.filter(importantControl),historyPage=query.includeDetails?history:history.slice(-20),historyRead={tool:'read_canvas_changes',after_sequence:0,through_sequence:page.watermark,limit:100};
 const remaining=ordered.slice(query.nodeLimit),remainingPage=query.includeDetails?remaining:remaining.slice(0,25);
 const relationScope=relationships.filter(relation=>(included.has(relation.sourceNodeID)||included.has(relation.targetNodeID))&&(!scope||scope.has(relation.sourceNodeID)&&scope.has(relation.targetNodeID)));
 const relationPage=query.includeDetails?relationScope:relationScope.slice(0,40);
 const goal=workspace.goal&&scope?{...workspace.goal,plan:workspace.goal.plan.filter(step=>object(step)&&Array.isArray(step.nodeIds)&&step.nodeIds.some(id=>scope.has(String(id))))}:workspace.goal;
 const evidence=activityEvidence(task,state.runs,workspace,state.assets,related,!!scope,!!query.includeDetails);
 return {protocol:'canvas-context/1',projectId:task.id,goalId:workspace.goal?.id??null,
  view:{taskRevision:task.revision,semanticRevision:workspace.semanticRevision,layoutRevision:workspace.layoutRevision,eventSequence:workspace.events.at(-1)?.sequence??0},
  coverage:{partial:includedNodeIds.length<allIds.size,totalNodes:allIds.size,includedNodeIds,requestedNodeIds:requested,missingNodeIds:requested.filter(id=>!allIds.has(id)),scopeTotalNodes:ordered.length,remainingNodeIds:remainingPage,remainingCoverage:listCoverage(remaining.length,remainingPage.length,detailsRead),scopeNodeIds:shownScope??null,scopeNodeCoverage:scopeIds?listCoverage(scopeIds.length,shownScope!.length,detailsRead):null},
  ...evidence,
  control:{goal:project(goal),diagnostics:{items:diagnosticPage.map(project),...listCoverage(diagnostics.length,diagnosticPage.length,detailsRead)},
   runs:runPage.map(project),runCoverage:{...listCoverage(runs.length,runPage.length,detailsRead),totalProjectRuns:state.runs.length,allUnresolvedIncludedInCritical:true},
   critical:{runs:criticalRuns.map(run=>({id:run.id,goalId:run.goalId,operation:run.operation,status:run.status,cancelRequestedAt:run.cancelRequestedAt,dispatchUnconfirmed:run.dispatchUnconfirmed})),coverage:{total:criticalRuns.length,included:criticalRuns.length,complete:true},agentTasks:workspace.agentTasks.filter(member=>['running','queued','waiting_dependencies','cancelled'].includes(member.status)).map(member=>({id:member.id,goalId:member.goalId,runId:member.runId,status:member.status}))},
   agentTasks:memberPage.map(({fingerprint,...member})=>project(member)),agentTaskCoverage:{...listCoverage(members.length,memberPage.length,detailsRead),totalProjectAgentTasks:workspace.agentTasks.length,filtered:!!scope,goalId:workspace.goal?.id??null},
   questions:(query.includeDetails?workspace.goal?.questions??[]:(workspace.goal?.questions??[]).slice(-12)).map(project),questionCoverage:listCoverage(workspace.goal?.questions?.length??0,query.includeDetails?workspace.goal?.questions?.length??0:Math.min(12,workspace.goal?.questions?.length??0),detailsRead),
   history:{items:historyPage.map(event=>({id:event.id,sequence:event.sequence,type:event.type,goalId:event.goalId,runId:event.runId,agentTaskId:event.agentTaskId})),...listCoverage(history.length,historyPage.length,historyRead),watermark:page.watermark},readWith:detailsRead},
  nodes:includedNodeIds.map(id=>{const node=task.graph.nodes.find(n=>n.id===id)!,records=recordsByNode.get(id)??[],latest=records.at(-1);const selections=state.images.filter(image=>image.nodeId===id).map(image=>({contentId:image.id,current:image.current,candidateCount:image.candidateCount}));
   const shownSelections=query.includeDetails?selections:selections.slice(0,16),freshness=selectedFreshness(id,state,latest),shownFreshness=query.includeDetails?freshness.selections:freshness.selections.slice(0,16);
   const nodeRead={tool:'read_canvas_context',node_ids:[id],include_details:true,node_limit:query.nodeLimit};
   return {id,type:node.type,label:bounded(node.data.label,id),configuration:bounded({definitionVersion:node.definitionVersion??1,config:node.data.config??{},inputsValues:node.data.inputsValues??{},...Object.fromEntries(Object.entries(node.data).filter(([key])=>!['label','config','inputsValues'].includes(key)))},id),currentSelection:shownSelections,selectionCoverage:listCoverage(selections.length,shownSelections.length,nodeRead),
    execution:latest?bounded({recordId:latest.id,runId:latest.runId,status:latest.status,inputs:latest.inputs,outputs:latest.outputs,config:latest.config,imageInputs:latest.imageInputs,error:latest.error,failure:latest.failure},id):null,
    freshness:{...freshness,selections:shownFreshness,selectionCoverage:listCoverage(freshness.selections.length,shownFreshness.length,nodeRead),pendingNodeIds:query.includeDetails?freshness.pendingNodeIds:freshness.pendingNodeIds.slice(0,16),pendingCoverage:listCoverage(freshness.pendingNodeIds.length,query.includeDetails?freshness.pendingNodeIds.length:Math.min(16,freshness.pendingNodeIds.length),nodeRead)},review:selectedReviews(state.images.filter(image=>image.nodeId===id),state.assets,workspace,!!query.includeDetails,nodeRead)};}),
  relationships:relationPage.map(r=>query.includeDetails||!r.assetRefs||r.assetRefs.length<=32?r:{...r,assetRefs:r.assetRefs.slice(0,32),coverage:{partial:true,totalAssetRefs:r.assetRefs.length},readWith:detailsRead}),relationshipCoverage:listCoverage(relationScope.length,relationPage.length,detailsRead),changes,
  materials:{totalAssets:state.assets.length,imageCount:state.assets.filter(asset=>asset.mimeType.startsWith('image/')).length},
  readMore:{nodes:{nodeIds:remainingPage,...listCoverage(remaining.length,remainingPage.length,detailsRead)},changes:{tool:'read_canvas_changes',after_sequence:changes.nextSequence,through_sequence:changes.watermark,limit:100},fullState:{tool:'get_latest_task'}}};
}
