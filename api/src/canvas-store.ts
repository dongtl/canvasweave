import type {Asset,AssetRef,CanvasAction,ExecuteRequest,NodeRun,Run,Task,WorkflowNode} from './contracts.js';
import type {Db} from './database.js';
import {ApiError,applyOperations,nonempty,now,object,uuid,validateMaterialRefs} from './domain.js';
import {readCanvas} from './node-records.js';
import {assertRunAuthority,checkRevision,event,readWorkspace,writeWorkspace} from './workspace.js';
import {assetRef,imageAsset,imageView,withSelection,type CanvasState} from './canvas-images.js';
import {canonical,checkOperationPreview,checkedTargets,pinnedAncestors,rebindLegacy,restoreMatchingResults,updatePlan} from './canvas-updates.js';
import {assetIds,executionWithAncestors,resolveInput,resolveTemplate} from './acceptance.js';
import {canvasNodeSize, findNodePosition} from './canvas-layout.js';

export type CanvasCommand='select'|'edit'|'update'|'retry'|'operation';
export const unresolvedEditMessage='相同位置、底图与设置的图片修改仍待确认，请先核实原运行。';

function candidateTargets(saved:ExecuteRequest){
  const {run,task,reuseOutputs}=saved;
  const action=run.canvasAction;
  const candidates=task.graph.nodes.flatMap(node=>{
    if(node.type!=='image.edit')return [];
    const isEditTarget=action?.kind==='edit'&&(run.nodeId===node.id||(run.targetNodeIds??saved.nodeIds)?.includes(node.id));
    const slot=(isEditTarget?action.contentId:undefined)??(node.data.canvasRole==='candidate'?node.data.canvasTarget:undefined);
    return typeof slot==='string'?[{node,slot}]:[];
  });
  if(!candidates.length)return [];
  const scope=executionWithAncestors(task.graph,run,reuseOutputs);
  return candidates.filter(({node})=>scope.has(node.id)&&!Object.hasOwn(reuseOutputs??{},node.id));
}

function candidateEditKey(saved:ExecuteRequest,node:WorkflowNode,slot:string,record?:NodeRun){
  const lookup=(id:string)=>saved.reuseOutputs?.[id];
  const input=(name:string)=>{
    if(record?.inputs&&Object.hasOwn(record.inputs,name))return record.inputs[name];
    const binding=node.data.inputsValues?.[name];
    return binding?resolveInput(binding,lookup):undefined;
  };
  const pin=(value:unknown)=>{
    if(!object(value)||typeof value.assetId!=='string')return;
    const asset=saved.assets.find(a=>a.id===value.assetId);
    return [value.assetId,value.version??asset?.version??null];
  };
  const action=saved.run.canvasAction;
  const base=pin(record?.imageInputs?.[slot]??input('image')??action?.sourceSelections?.[slot]??{assetId:action?.baseAssetId});
  const prompt=input('prompt'),extra=input('references')??[];
  if(!base||typeof prompt!=='string'||!Array.isArray(extra))return;
  const references=extra.map(pin);
  if(references.includes(undefined))return;
  // These are the image.edit v1 execution defaults. Compare actual submitted inputs
  // when available, otherwise resolve the bindings against this run's immutable pins.
  const config={...node.data.config,...record?.config};
  const size=typeof config.size==='string'?resolveTemplate(config.size,lookup):'1728x2304';
  if(size===undefined)return;
  return canonical([slot,node.definitionVersion??1,base,prompt,references,size,config.preserveReference??true]);
}

export async function hasUnresolvedCanvasEdit(db:Db,saved:ExecuteRequest,claiming:boolean){
  const keys=new Set(candidateTargets(saved).map(({node,slot})=>candidateEditKey(saved,node,slot)).filter(key=>key!==undefined));
  if(!keys.size)return false;
  const rows=await db.many(`SELECT r.input_snapshot,r.status,
    (SELECT json_group_array(json(n.body)) FROM ${db.table('media_workflow_node_runs')} n
      WHERE n.run_id=r.id AND n.node_type='image.edit') AS edits
    FROM ${db.table('media_workflow_runs')} r WHERE r.task_id=? AND r.id<>?
      AND r.operation NOT IN ('chat','delegate','resume') AND (
        r.status='running' OR (r.status='queued' AND ?=0) OR EXISTS (
          SELECT 1 FROM ${db.table('media_workflow_node_runs')} n WHERE n.run_id=r.id
            AND n.node_type='image.edit' AND n.status IN ('unknown','running')))`,[saved.task.id,saved.run.id,claiming?1:0]);
  for(const row of rows){
    const prior:ExecuteRequest=JSON.parse(row.input_snapshot),edits:NodeRun[]=JSON.parse(row.edits);
    for(const {node,slot} of candidateTargets(prior)){
      const attempts=edits.filter(n=>n.nodeId===node.id);
      const pending=attempts.filter(n=>n.status==='unknown'||n.status==='running');
      // Never let two pre-upgrade queued equivalents block each other. The first
      // successful claim becomes visible to the other within the same task lock.
      const mayStillStart=row.status==='running'||(!claiming&&row.status==='queued');
      const unresolved:Array<NodeRun|undefined>=!attempts.length&&mayStillStart?[undefined]:pending;
      for(const record of unresolved){
        const key=candidateEditKey(prior,node,slot,record);
        if(key!==undefined&&keys.has(key))return true;
      }
    }
  }
  return false;
}
type CanvasResult={task?:Task;images?:CanvasState['images'];run?:Run;nodeId?:string};
interface CanvasPersistence {
  verifyImage:(asset:Asset)=>Promise<void>;
  task:(next:Task,reason:string,before:CanvasState)=>Promise<void>;
  run:(run:Run,input:ExecuteRequest)=>Promise<void>;
}
export async function canvasAuthority(db:Db,task:Task,parentId:unknown,writing:boolean) {
  if(!nonempty(parentId,128))throw new ApiError(400,'PARENT_RUN_REQUIRED','需要上级运行标识');
  const row=await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND id=?`,[task.id,parentId]);
  if(!row)throw new ApiError(404,'RUN_NOT_FOUND','上级运行不属于本项目');
  const parent=JSON.parse(row.body) as Run;
  if(parent.status!=='running'||!['chat','resume','delegate'].includes(parent.operation))
    throw new ApiError(409,'RUN_FINISHED','需要活动的对话或专家运行');
  if(writing&&parent.deliveryReview)throw new ApiError(409,'REVIEW_ONLY','复查运行只能读取现有图片');
  assertRunAuthority(await readWorkspace(db,task.id),parent);
  return parent;
}
function selections(state:CanvasState,ids?:string[]):Record<string,AssetRef> {
  return Object.fromEntries(state.images.filter(v=>!ids||ids.includes(v.nodeId)).map(v=>[v.id,assetRef(imageAsset(state.assets,v.current.assetId))]));
}
function newRun(task:Task,ids:string[],action:CanvasAction,parent?:Run):Run {
  return {id:uuid(),taskId:task.id,operation:'execute',status:'queued',scope:'node',nodeId:ids[0],targetNodeIds:ids,
    inputRevision:task.revision,canvasAction:action,createdAt:now(),updatedAt:now(),
    ...(parent?{parentRunId:parent.id,goalId:parent.goalId,agentTaskId:parent.agentTaskId}:{})};
}
async function retry(db:Db,state:Awaited<ReturnType<typeof readCanvas>>,id:string,input:Record<string,any>,persist:CanvasPersistence) {
  const row=await db.one(`SELECT body,input_snapshot FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[id,state.task.id]);
  if(!row)throw new ApiError(404,'RUN_NOT_FOUND','找不到这批更新');
  const previous:Run=JSON.parse(row.body),saved:ExecuteRequest=JSON.parse(row.input_snapshot);
  if(previous.canvasAction?.kind!=='update'||!['failed','interrupted','unknown'].includes(previous.status))
    throw new ApiError(409,'RETRY_UNAVAILABLE','这批更新尚未结束或没有明确失败项');
  // Check sibling retries too, so a new request ID cannot resubmit a running or already successful item.
  const familyRoot=(run:Run):string=>{
    const seen=new Set<string>();
    while(run.canvasAction?.retryOf&&!seen.has(run.id)){
      seen.add(run.id);const parent=state.runs.find(r=>r.id===run.canvasAction?.retryOf);
      if(!parent)break;run=parent;
    }
    return run.id;
  };
  const family=state.runs.filter(r=>r.canvasAction?.kind==='update'&&familyRoot(r)===familyRoot(previous));
  const records=state.records.filter(r=>r.runId===id);
  const failed=(previous.targetNodeIds??[]).filter(nodeId=>{
    const attempts=records.filter(r=>r.nodeId===nodeId);
    if(!attempts.length||attempts.some(r=>r.status!=='failed'))return false;
    return !family.some(sibling=>sibling.id!==id&&sibling.targetNodeIds?.includes(nodeId)&&
      (['running','queued','unknown'].includes(sibling.status)||state.records.some(r=>r.runId===sibling.id&&r.nodeId===nodeId&&['succeeded','running','unknown'].includes(r.status))));
  });
  const ids=input.nodeIds??failed;
  if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||ids.some(id=>!failed.includes(id)))
    throw new ApiError(409,'RETRY_UNAVAILABLE','只能重试有明确失败记录且未重新提交的结果');
  const effective={...saved.reuseOutputs};
  const requiredAssets=new Set<string>(saved.assets.map(a=>a.id));
  for(const r of records.filter(r=>r.status==='succeeded'&&r.outputs)){
    effective[r.nodeId]=r.outputs!;for(const aid of assetIds(r.outputs))requiredAssets.add(aid);
  }
  const pinned=pinnedAncestors(saved.task,ids,effective);
  const run=newRun(saved.task,ids,{...previous.canvasAction,retryOf:id});
  await persist.run(run,{...saved,run,nodeIds:ids,reuseOutputs:{...saved.reuseOutputs,...pinned},assets:state.assets.filter(a=>requiredAssets.has(a.id))});
  return {run};
}
export async function executeCanvasCommand(db:Db,task:Task,kind:CanvasCommand,resource:string,input:Record<string,any>,internal:boolean,persist:CanvasPersistence):Promise<{result:CanvasResult;created:boolean}>{
  const parent=internal?await canvasAuthority(db,task,input.parentRunId,true):undefined;
  if(!nonempty(input.requestId,128)||['__proto__','constructor','prototype'].includes(input.requestId))
    throw new ApiError(400,'INVALID_REQUEST_ID','需要有效的请求标识');
  const fingerprint=canonical({kind,resource,input,internal});
  const saved=(await readWorkspace(db,task.id)).commands;
  if(Object.hasOwn(saved,input.requestId)){
    const previous=saved[input.requestId];
    if(previous.fingerprint!==fingerprint)throw new ApiError(409,'IDEMPOTENCY_CONFLICT','请求标识已用于其他操作');
    return {result:previous.result as CanvasResult,created:false};
  }
  if(kind!=='retry'){
    if(!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0)throw new ApiError(400,'INVALID_REVISION','需要有效的项目版本');
    await checkRevision(db,task,input.expectedRevision);
  }
  const state=await readCanvas(db,task);
  const save=async(next:Task)=>{
    validateMaterialRefs(next.graph,state.assets);await persist.task(next,'canvas.'+kind,state);return next;
  };
  const submit=async(next:Task,targets:string[],action:CanvasAction)=>{
    const run=newRun(next,targets,action,parent);
    const reuseOutputs=pinnedAncestors(next,targets,state.effective,state);
    await persist.run(run,{run,task:next,assets:state.assets,nodeIds:targets,reuseOutputs,admission:{source:parent?'agent':'human'}});
    return run;
  };
  let result:CanvasResult;
  if(kind==='select'){
    const view=imageView(state,resource);
    if(view.current.assetId!==input.expectedCurrentAssetId)throw new ApiError(409,'CANVAS_SELECTION_CHANGED','当前图片已变化，请刷新后选择');
    const asset=imageAsset(state.assets,input.assetId);
    if((input.assetVersion!==undefined&&input.assetVersion!==asset.version)||(input.version!==undefined&&input.version!==asset.version))
      throw new ApiError(400,'INVALID_CANVAS_VERSION','素材真实版本不匹配');
    await persist.verifyImage(asset);
    let selected=withSelection(task,view,asset,state.assets,true);
    if(view.versions.some(v=>!v.candidate&&v.assetId===asset.id)&&asset.id!==view.current.assetId)
      selected=restoreMatchingResults(await readCanvas(db,selected),view.id);
    const next=await save(selected);
    result={task:next,images:(await readCanvas(db,next)).images};
  }else if(kind==='edit'){
    const view=imageView(state,resource);
    if(!view.versions.some(v=>v.assetId===input.baseAssetId))throw new ApiError(400,'INVALID_EDIT_BASE','修改底图必须来自所选位置的版本');
    if(!nonempty(input.prompt)||input.size!==undefined&&(!nonempty(input.size,32)||!/^(?:1K|1\.5K|2K|3K|4K|[1-9]\d{0,4}x[1-9]\d{0,4})$/.test(input.size)))
      throw new ApiError(400,'INVALID_EDIT','修改说明或图片尺寸无效');
    const baseAsset=imageAsset(state.assets,input.baseAssetId);
    await persist.verifyImage(baseAsset);
    const base=assetRef(baseAsset);
    const source=task.graph.nodes.find(n=>n.id===view.nodeId)!;
    const node:WorkflowNode={id:uuid(),type:'image.edit',definitionVersion:1,position:source.position,
      data:{label:'AI 修改',canvasRole:'candidate',canvasTarget:resource,config:{preserveReference:true,...(input.size?{size:input.size}:{})},
      inputsValues:{image:{type:'constant',content:base},prompt:{type:'constant',content:input.prompt}}}};
    node.position=findNodePosition(task.graph,{sourceIds:[source.id],size:canvasNodeSize(node)});
    const next=await save(applyOperations(task,[{type:'add_node',node}]));
    const run=await submit(next,[node.id],{kind:'edit',contentId:resource,baseAssetId:base.assetId,sourceSelections:{...selections(state),[resource]:base}});
    result={task:next,run,nodeId:node.id};
  }else if(kind==='update'){
    const plan=updatePlan(state,input.contentId,state.runs);
    if(plan.scopeHash!==input.scopeHash)throw new ApiError(409,'CANVAS_SCOPE_CHANGED','更新范围或输入版本已变化，请重新预览');
    const targets=checkedTargets(plan,input.nodeIds);
    const rebound=rebindLegacy(state,imageView(state,input.contentId),targets);
    const next=rebound===task?task:await save(rebound);
    result={run:await submit(next,targets,{kind:'update',contentId:input.contentId,sourceSelections:selections(state),targetSelections:selections(state,targets)})};
  }else if(kind==='retry'){
    result=await retry(db,state,resource,input,persist);
  }else{
    if(typeof input.run!=='boolean'||input.edges!==undefined&&!Array.isArray(input.edges)||!object(input.node))
      throw new ApiError(400,'INVALID_OPERATION','操作配置、连线或运行选项无效');
    const node=input.node;
    if(object(node.data)&&(node.data.canvasRole!==undefined||node.data.canvasTarget!==undefined))throw new ApiError(400,'INVALID_OPERATION','候选身份由修改图片操作创建');
    const edges=input.edges??[];
    if(edges.some((e:unknown)=>!object(e)||(e.targetNodeID!==node.id&&e.sourceNodeID!==node.id)))
      throw new ApiError(400,'INVALID_OPERATION','新增连线必须连接本操作');
    const updated=applyOperations(task,[{type:'add_node',node},...(edges.length?[{type:'set_edges',edges:[...task.graph.edges,...edges]}]:[])]);
    if(input.run)checkOperationPreview(updated.graph.nodes.find(n=>n.id===node.id)!,state,input.expectedImages);
    const next=await save(updated);
    result={task:next,...(input.run?{run:await submit(next,[String(node.id)],{kind:'operation',sourceSelections:selections(state)})}:{})};
  }
  const workspace=await readWorkspace(db,task.id);
  if(result.run)for(const recorded of workspace.events)if(recorded.commandId===input.requestId&&recorded.type==='canvas.changed'){
    recorded.runId=result.run.id;recorded.data={...(recorded.data as object),runSubmitted:true,runId:result.run.id};
  }
  workspace.commands[input.requestId]={fingerprint,result};
  event(workspace,task.id,'canvas.'+kind,{contentId:resource||input.contentId,targetNodeIds:result.run?.targetNodeIds,runSubmitted:!!result.run,...(result.run?{runId:result.run.id}:{})},{commandId:input.requestId,...(result.run?{runId:result.run.id}:{})});
  await writeWorkspace(db,task.id,workspace);
  return {result,created:true};
}

