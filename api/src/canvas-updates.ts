import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {workflowArrayIndex} from './contracts.js';
import type {CanvasImageView,CanvasUpdateItem,CanvasUpdatePlan,GraphOperation,InputValue,NodeRun,Run,Task,WorkflowNode} from './contracts.js';
import {assetIds,currentInputsMatch,isPaidImageNode,resolveInput} from './acceptance.js';
import {ApiError,applyOperations,object,templateSelectors} from './domain.js';
import {nodeResultIsStale} from './workflow-staleness.js';
import {assetRef,constantInput,imageView,withSelection,type CanvasState} from './canvas-images.js';

export function canonical(value:unknown):string {
  return JSON.stringify(value,(_key,v)=>object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
}
function members(value:InputValue) {return value.type==='collection'?value.content:[value];}
function selectors(value:InputValue):string[][] {
  return members(value).flatMap(v=>v.type==='ref'?[v.content]:v.type==='template'?templateSelectors(v.content):[]);
}
function nodeSelectors(node:WorkflowNode) {
  return [...Object.values(node.data.inputsValues??{}).flatMap(selectors),
    ...Object.values(node.data.config??{}).flatMap(v=>typeof v==='string'?selectors({type:'template',content:v}):[])];
}
function readsSlot(path:string[],view:CanvasImageView,arraySlot:boolean) {
  return path[0]===view.nodeId&&path[1]===view.output&&(!arraySlot||path.length===2||workflowArrayIndex(path[2])===view.index);
}
export function checkOperationPreview(node:WorkflowNode,state:CanvasState,expected:unknown) {
  const positions=new Map<string,CanvasImageView>();
  for(const path of nodeSelectors(node)){
    const slots=state.images.filter(view=>readsSlot(path,view,state.arraySlots.has(view.id))).sort((a,b)=>a.index-b.index);
    for(const view of slots)positions.set(view.id,view);
  }
  if(expected===undefined&&!positions.size)return;
  if(!Array.isArray(expected)||expected.length!==positions.size||[...positions.values()].some((view,index)=>{
    const ref=expected[index],asset=state.assets.find(a=>a.id===view.current.assetId);
    return !object(ref)||!asset||ref.contentId!==view.id||ref.assetId!==asset.id||ref.version!==asset.version||
      (ref.mimeType!==undefined&&ref.mimeType!==asset.mimeType);
  }))throw new ApiError(409,'CANVAS_PREVIEW_CHANGED','操作预览中的图片或版本已变化，请重新确认素材');
}
// Legacy constants carry an asset identity but no slot. Resolve each member independently.
function constantSources(node:WorkflowNode,state:CanvasState) {
  const result=new Map<string,CanvasImageView[]>();
  if(node.type==='input'||node.data.canvasRole==='candidate')return result;
  const constants=Object.values(node.data.inputsValues??{}).flatMap(v=>members(v).flatMap(m=>m.type==='constant'?assetIds(m.content):[]));
  for(const id of new Set(constants)){
    const possible=state.images.filter(v=>v.nodeId!==node.id&&v.versions.some(version=>!version.candidate&&version.assetId===id));
    const producer=state.assets.find(a=>a.id===id)?.nodeId;
    const owned=possible.filter(v=>v.nodeId===producer);
    result.set(id,owned.length?owned:possible);
  }
  return result;
}
function inferredSources(node:WorkflowNode,state:CanvasState) {
  return [...new Set([...constantSources(node,state).values()].filter(group=>group.length===1).flat())];
}
function directDependencies(record:NodeRun,node:WorkflowNode,state:CanvasState) {
  const result=new Set<string>();
  if(node.type==='input'||node.data.canvasRole==='candidate')return result;
  const lookup=(id:string)=>state.effective[id];
  const bindings=Object.entries(node.data.inputsValues??{}).map(([key,binding])=>({binding,actual:record.inputs[key]}));
  for(const [key,value] of Object.entries(node.data.config??{})){
    if(typeof value==='string'&&value.includes('{{'))bindings.push({binding:{type:'template',content:value},actual:record.config?.[key]});
  }
  const sources=constantSources(node,state);
  for(const view of state.images){
    if(view.nodeId===node.id)continue;
    const captured=record.imageInputs?.[view.id];
    if(captured&&(record.stale||captured.assetId!==view.current.assetId||captured.version!==view.current.assetVersion))result.add(view.id);
    const arraySlot=state.arraySlots.has(view.id);
    for(const {binding,actual} of bindings){
      const ids=assetIds(actual);
      const literals=members(binding).flatMap(m=>m.type==='constant'?assetIds(m.content):[]);
      if(literals.some(id=>sources.get(id)?.includes(view)&&ids.includes(id)&&(record.stale||id!==view.current.assetId)))result.add(view.id);
      if(captured||!selectors(binding).some(p=>readsSlot(p,view,arraySlot)))continue;
      const resolved=resolveInput(binding,lookup);
      if(isDeepStrictEqual(resolved,actual))continue;
      // Template strings and scalar selectors can consume a projection of a file (e.g. its assetId).
      // Vary this slot alone to establish whether the changed output field can explain the saved input.
      for(const previous of view.versions){
        if(previous.candidate||previous.assetId===view.current.assetId)continue;
        const asset=state.assets.find(a=>a.id===previous.assetId);if(!asset)continue;
        const outputs={...lookup(view.nodeId)};
        if(arraySlot){
          const values=[...(outputs[view.output] as unknown[])];values[view.index]=assetRef(asset);outputs[view.output]=values;
        }else outputs[view.output]=assetRef(asset);
        const then=resolveInput(binding,id=>id===view.nodeId?outputs:lookup(id));
        if(!isDeepStrictEqual(then,resolved)&&(isDeepStrictEqual(then,actual)||ids.includes(previous.assetId)||
          typeof actual==='string'&&actual.includes(previous.assetId)))result.add(view.id);
      }
    }
  }
  return result;
}
export function applyCanvasFreshness(state:CanvasState) {
  const {task,images,latest}=state;
  const nodes=new Map(task.graph.nodes.map(n=>[n.id,n]));
  const reasons=new Map<string,Set<string>>();
  const normalized=new Map<string,Task['graph']>();
  for(const record of state.records){
    if(!record.stale||!task.imageSelections)continue;
    const captured=state.captured?.get(record.runId);if(!captured)continue;
    let graph=normalized.get(record.runId);
    if(!graph){
      const operations:GraphOperation[]=[];
      for(const n of captured.nodes){
        const current=nodes.get(n.id);
        for(const [key,old] of Object.entries(n.data.inputsValues??{})){
          const currentBinding=current?.data.inputsValues?.[key];if(!currentBinding||canonical(old)===canonical(currentBinding))continue;
          let value=old;
          for(const v of images)if(selectors(currentBinding).some(path=>readsSlot(path,v,state.arraySlots.has(v.id))))
            value=legacyReplacement(value,v,state.arraySlots.has(v.id))??value;
          if(canonical(value)===canonical(currentBinding))operations.push({type:'bind_input',id:n.id,inputName:key,value});
        }
      }
      try{graph=operations.length?applyOperations({...task,graph:captured},operations).graph:captured;}
      catch{graph=captured;}
      normalized.set(record.runId,graph);
    }
    record.stale=nodeResultIsStale(graph,task.graph,record.nodeId);
  }
  state.semanticStale=new Set(state.records.filter(r=>r.stale).map(r=>r.id));
  for(const rec of state.records) {
    const node=nodes.get(rec.nodeId);
    if(node)reasons.set(rec.id,directDependencies(rec,node,state));
  }
  // References form a DAG, including collection and template members. Order-only edges do not consume pixels.
  function affectedOutput(path:string[],origin:CanvasImageView):boolean {
    if(path[0]===origin.nodeId)return readsSlot(path,origin,state.arraySlots.has(origin.id));
    const node=nodes.get(path[0]),record=latest.get(path[0]);
    if(!node||!record||!reasons.get(record.id)?.has(origin.id))return false;
    const covered=images.filter(v=>readsSlot(path,v,state.arraySlots.has(v.id)));
    if(covered.length&&covered.every(v=>{
      const output=record.outputs?.[v.output],item=Array.isArray(output)?output[v.index]:output;
      return !!task.imageSelections?.[v.id]?.selectionRevision&&object(item)&&item.assetId!==v.current.assetId;
    }))return false;
    if(node.type!=='output'||path[1]!=='value')return true;
    const binding=node.data.inputsValues?.value;
    if(binding?.type==='ref')return affectedOutput([...binding.content,...path.slice(2)],origin);
    if(binding?.type==='collection'&&/^\d+$/.test(path[2]??'')){
      let index=Number(path[2]);
      for(const member of binding.content){
        const value=resolveInput(member,id=>state.effective[id]);
        const size=Array.isArray(value)?value.length:1;
        if(index<size){
          if(member.type==='ref')return affectedOutput([...member.content,...(Array.isArray(value)?[String(index)]:[]),...path.slice(3)],origin);
          return assetIds(Array.isArray(value)?value[index]:value).some(id=>origin.versions.some(v=>v.assetId===id));
        }
        index-=size;
      }
    }
    return true;
  }
  const complete=new Set<string>();
  const visit=(node:WorkflowNode)=>{
    if(complete.has(node.id))return;complete.add(node.id);
    if(node.data.canvasRole==='candidate')return;
    const paths=[...nodeSelectors(node),...inferredSources(node,state).map(v=>[v.nodeId,v.output,...(state.arraySlots.has(v.id)?[String(v.index)]:[])])];
    for(const path of paths) {
      const upstream=nodes.get(path[0]);if(!upstream)continue;
      visit(upstream);
      const produced=latest.get(upstream.id);
      if(!produced)continue;
      const pending=reasons.get(produced.id);
      if(!pending?.size)continue;
      for(const record of state.records.filter(r=>r.nodeId===node.id)) {
        const own=reasons.get(record.id);
        for(const id of pending)if(affectedOutput(path,imageView(state,id)))own?.add(id);
      }
    }
  };
  for(const n of nodes.values())visit(n);
  for(const rec of state.records){
    const pending=reasons.get(rec.id);
    if(!pending?.size)continue;
    rec.stale=true;
    if(latest.get(rec.nodeId)?.id===rec.id)for(const id of pending)imageView(state,id).pendingNodeIds.push(rec.nodeId);
  }
  return state;
}
function legacyReplacement(input:InputValue,view:CanvasImageView,arraySlot:boolean,eligible?:Set<string>):InputValue|undefined {
  const history=eligible??new Set(view.versions.filter(v=>!v.candidate).map(v=>v.assetId));
  const ref={type:'ref' as const,content:[view.nodeId,view.output,...(arraySlot?[String(view.index)]:[])]};
  const matches=(v:unknown)=>object(v)&&typeof v.assetId==='string'&&history.has(v.assetId);
  if(input.type==='constant' && matches(input.content))return ref;
  const result:Array<{type:'constant';content:unknown}|typeof ref>=[];
  let changed=false;
  if(input.type!=='collection' && !(input.type==='constant'&&Array.isArray(input.content)))return;
  for(const member of input.type==='collection'?input.content:[input]){
    if(member.type==='ref'){result.push(member);continue;}
    if(Array.isArray(member.content)&&member.content.some(matches)){
      changed=true;for(const v of member.content)result.push(matches(v)?ref:{type:'constant',content:v});
    }else if(matches(member.content)){changed=true;result.push(ref);}
    else result.push(member);
  }
  if(changed)return {type:'collection',content:result};
}
export function rebindLegacy(state:CanvasState,view:CanvasImageView,targets:string[]) {
  const operations:GraphOperation[]=[];
  for(const node of state.task.graph.nodes.filter(n=>targets.includes(n.id)&&n.id!==view.nodeId)){
    for(const [key,input] of Object.entries(node.data.inputsValues??{})) {
      let value=input;
      for(const [assetId,matches] of constantSources(node,state)){
        if(!matches.some(v=>v.id===view.id||targets.includes(v.nodeId)))continue;
        if(matches.length!==1)throw new ApiError(409,'CANVAS_AMBIGUOUS_INPUT','旧素材对应多个图片位置，请明确绑定所需位置');
        const [source]=matches;
        value=legacyReplacement(value,source,state.arraySlots.has(source.id),new Set([assetId]))??value;
      }
      if(value!==input)operations.push({type:'bind_input',id:node.id,inputName:key,value});
    }
  }
  return operations.length?applyOperations(state.task,operations):state.task;
}
function conditionFact(node:WorkflowNode,effective:CanvasState['effective'],state?:CanvasState):{value:boolean}|undefined {
  const input=node.data.inputsValues?.value;
  if(input?.type==='constant'&&typeof input.content==='boolean')return {value:input.content};
  const record=state?.latest.get(node.id);
  if(state&&(!record||record.status!=='succeeded'||record.stale||!currentInputsMatch(node,record,id=>effective[id])))return;
  const output=effective[node.id];
  if(typeof output?.value==='boolean')return {value:output.value};
}
// Unknown values may activate either port. Admission can require a saved value for every non-executed gate.
function controlPaths(task:Task,gateValue:(node:WorkflowNode)=>boolean|undefined) {
  const nodes=new Map(task.graph.nodes.map(node=>[node.id,node]));
  const active=new Map<string,boolean>();
  function reachable(id:string):boolean {
    if(active.has(id))return active.get(id)!;
    const incoming=task.graph.edges.filter(edge=>edge.targetNodeID===id);
    const branches=incoming.map(openEdge);
    const result=!incoming.length||branches.some(Boolean);active.set(id,result);return result;
  }
  function openEdge(edge:Task['graph']['edges'][number]){
    if(!reachable(edge.sourceNodeID))return false;
    const source=nodes.get(edge.sourceNodeID)!;
    if(source.type!=='condition')return true;
    const value=gateValue(source);
    return value===undefined||String(value)===edge.sourcePortID;
  }
  return {reachable,openEdge};
}
export function updatePlan(state:CanvasState,contentId:string,runs:Run[]):CanvasUpdatePlan {
  const view=imageView(state,contentId);
  const required=new Set(view.pendingNodeIds);
  const {reachable,openEdge}=controlPaths(state.task,node=>conditionFact(node,state.effective,state)?.value);
  const edges=state.task.graph.edges;
  const nodes=new Map(state.task.graph.nodes.map(n=>[n.id,n]));
  const ready=(id:string)=>Object.hasOwn(state.effective,id)&&(!state.latest.get(id)?.stale||id===view.nodeId);
  const items:CanvasUpdateItem[]=[];
  const visited=new Set<string>();
  function visit(id:string) {
    if(visited.has(id)||id===view.nodeId)return;
    visited.add(id);
    const node=nodes.get(id)!;
    if(!reachable(id)){
      items.push({nodeId:id,nodeType:node.type,label:node.data.label,dependencies:[],modelCalls:0,localTasks:0,blockedReason:'当前条件分支已关闭'});
      return;
    }
    const dataSources=[...nodeSelectors(node).map(path=>path[0]),...inferredSources(node,state).map(v=>v.nodeId)];
    const controlSources=edges.filter(e=>e.targetNodeID===id&&openEdge(e)).map(e=>e.sourceNodeID);
    const parents=[...new Set([...controlSources,...dataSources])];
    const dependencies=parents.filter(p=>reachable(p)&&p!==view.nodeId&&(required.has(p)||!ready(p)));
    for(const p of dependencies){required.add(p);visit(p);}
    const model=isPaidImageNode(node)||node.type==='llm';
    const last=state.latest.get(id);
    const busy=runs.some(r=>['queued','running','unknown'].includes(r.status)&&r.canvasAction&&r.targetNodeIds?.includes(id));
    const ambiguous=[...constantSources(node,state).values()].some(matches=>matches.length>1&&matches.some(v=>v.id===contentId||required.has(v.nodeId)));
    const inactiveInput=dataSources.some(source=>!reachable(source));
    const blockedReason=inactiveInput?'当前条件分支未提供所需输入':ambiguous?'旧素材对应多个图片位置，请明确绑定所需位置':busy||last?.status==='unknown'||last?.status==='running'?'已有运行正在处理或提交结果待核实':undefined;
    items.push({nodeId:id,nodeType:node.type,label:node.data.label,dependencies:[...new Set(dependencies)],
      modelCalls:model?(node.type==='image.generate'?Math.max(1,Number(node.data.config?.count)||1):1):0,localTasks:model?0:1,
      ...(blockedReason?{blockedReason}:{})});
  }
  for(const id of required)visit(id);
  const graph={...state.task.graph,nodes:state.task.graph.nodes.map(({position,...n})=>{const {label,...data}=n.data;return {...n,data};})};
  const hash=canonical({contentId,graph,selections:state.images.map(v=>[v.id,v.current.assetId,v.current.assetVersion,state.task.imageSelections?.[v.id]?.selectionRevision??0]),
    items:items.map(({label,...item})=>item)});
  return {contentId,source:view.current,scopeHash:createHash('sha256').update(hash).digest('hex'),items};
}
export function checkedTargets(plan:CanvasUpdatePlan,ids:unknown):string[] {
  if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'))
    throw new ApiError(400,'INVALID_UPDATE_SCOPE','请选择需要更新的结果');
  for(const id of ids){
    const item=plan.items.find(i=>i.nodeId===id);
    if(!item||item.blockedReason||item.dependencies.some(p=>!ids.includes(p)))
      throw new ApiError(409,'INVALID_UPDATE_SCOPE',item?.blockedReason??'更新范围已变化或缺少必要前置结果');
  }
  return plan.items.filter(i=>ids.includes(i.nodeId)).map(i=>i.nodeId);
}
/** On an explicit restore, reuse a matching saved execution only for automatically managed result slots. */
export function restoreMatchingResults(state:CanvasState,sourceId:string):Task {
  const effective=structuredClone(state.effective);
  let task=state.task;
  const plan=updatePlan(state,sourceId,[]);
  const unresolved=new Set(plan.items.map(item=>item.nodeId));
  for(const {nodeId,dependencies} of plan.items){
    if(dependencies.some(id=>unresolved.has(id)))continue;
    const node=task.graph.nodes.find(n=>n.id===nodeId)!;
    const slots=state.images.filter(v=>v.nodeId===nodeId);
    if(!slots.length||slots.some(v=>!task.imageSelections?.[v.id]||task.imageSelections[v.id].selectionRevision!==0))continue;
    const matched=[...state.records].reverse().find(r=>r.nodeId===nodeId&&r.status==='succeeded'&&!state.semanticStale?.has(r.id)&&r.outputs&&
      currentInputsMatch(node,r,id=>effective[id])&&slots.every(v=>{
        const field=r.outputs?.[v.output],output=Array.isArray(field)?field[v.index]:field;
        return object(output)&&v.versions.some(old=>old.assetId===output.assetId);
      }));
    if(!matched)continue;
    for(const v of slots){
      const field=matched.outputs![v.output],output=Array.isArray(field)?field[v.index]:field;
      const asset=object(output)&&state.assets.find(a=>a.id===output.assetId);
      if(asset&&asset.id!==v.current.assetId)task=withSelection(task,v,asset,state.assets,false);
    }
    effective[nodeId]=structuredClone(matched.outputs!);
    unresolved.delete(nodeId);
  }
  return {...task,revision:state.task.revision};
}
export function pinnedAncestors(task:Task,targets:string[],effective:CanvasState['effective'],state?:CanvasState,onlySelected?:Set<string>) {
  const nodes=new Map(task.graph.nodes.map(n=>[n.id,n]));
  const parents=(id:string)=>task.graph.edges.filter(e=>e.targetNodeID===id);
  const executed=new Set<string>();
  const needed=new Set<string>();
  // An ordinary scoped run still executes unselected ancestors. A canvas run executes only its admitted targets.
  function frontier(id:string){
    if(executed.has(id))return;executed.add(id);
    for(const {sourceNodeID:parent} of parents(id)){
      if(targets.includes(parent)||(onlySelected&&!onlySelected.has(parent)))frontier(parent);
      else needed.add(parent);
    }
  }
  targets.forEach(frontier);
  const pinned:CanvasState['effective']=Object.create(null);
  if(onlySelected&&!needed.size)return pinned;
  const uses=new Map<string,{consumer:string;path:string[]}[]>();
  for(const id of executed){
    for(const path of nodeSelectors(nodes.get(id)!)){
      if(executed.has(path[0]))continue;
      needed.add(path[0]);const paths=uses.get(path[0])??[];paths.push({consumer:id,path});uses.set(path[0],paths);
    }
  }
  const unavailable=(id:string):never=>{throw new ApiError(409,'CANVAS_INPUT_UNAVAILABLE',`前置节点 ${nodes.get(id)?.data.label??id} 缺少当前可复用结果，请先更新`);};
  const {reachable:control}=controlPaths(task,node=>{
    if(executed.has(node.id))return;
    const fact=conditionFact(node,effective,state);
    if(!fact)return unavailable(node.id);
    pinned[node.id]=fact;return fact.value;
  });
  targets.forEach(control);
  const reachableParents=new Set([...executed].filter(control).flatMap(id=>parents(id).map(edge=>edge.sourceNodeID)));
  const byAsset=new Map(state?.assets.map(a=>[a.id,a]));
  for(const id of needed){
    if(Object.hasOwn(pinned,id))continue;
    const node=nodes.get(id)!;
    const reachable=control(id);
    const references=uses.get(id)??[];
    if(!reachable){
      if(references.some(({consumer})=>control(consumer)))return unavailable(id);
      // Another incoming branch activates this consumer. This closed parent contributes no data or control token.
      if(reachableParents.has(id))continue;
    }
    const output=effective[id];
    if(!output)return unavailable(id);
    if(state){
      const record=state.latest.get(id);
      const configured=node.type==='input'&&constantInput(node,byAsset)!==undefined;
      if(!configured&&record?.status!=='succeeded')return unavailable(id);
      const confirmed=references.length>0&&references.every(({path})=>{
        const slots=state.images.filter(v=>readsSlot(path,v,state.arraySlots.has(v.id)));
        return slots.length>0&&slots.every(v=>!!task.imageSelections?.[v.id]?.selectionRevision);
      });
      if(reachable&&!configured&&!confirmed&&
        (record?.stale||record&&!currentInputsMatch(node,record,source=>effective[source])))return unavailable(id);
    }
    pinned[id]=output;
  }
  return pinned;
}

