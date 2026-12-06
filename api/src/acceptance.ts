import {workflowArrayIndex} from './contracts.js';
import {isDeepStrictEqual} from 'node:util';
import type {AcceptanceBinding, AcceptanceCheck, AcceptanceContract, AcceptanceItem, Asset, Goal, InputValue, Message, NodeRun, RefValue, Run, StructuralRule, Task, Workflow, WorkflowNode} from './contracts.js';
import {executionNodeIds} from './conversation-state.js';
import {ApiError, fail, nonempty, object, now,templateReferencePattern} from './domain.js';
import {canvasState} from './canvas-images.js';
import {event, type Workspace} from './workspace.js';

const rules = new Set<unknown>(['media_type','count','independent','reference_coverage','current_inputs']);
const imageInputs:Record<string,string[]> = {
  'image.generate':['references'], 'image.edit':['image','references'], 'image.layout':['image'], 'image.grid':['images']
};
const paidImageTypes = new Set(['image.generate','image.edit','image_generation','generate_image']);
const bad = (message:string):never => {throw new ApiError(400,'INVALID_ACCEPTANCE',message);};
const validId = (value:unknown):value is string => typeof value==='string' && value.length<=128 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
const validIds = (value:unknown):value is string[] =>
  Array.isArray(value) && value.every(validId) && new Set(value).size===value.length;
const positive = (value:unknown):value is number => Number.isSafeInteger(value) && Number(value)>0;

export function referenceCoverageDeclarationIssue(item:AcceptanceItem):string|undefined {
  if(!item.inputItemIds?.length && item.checks.some(check=>check.kind==='structural'&&check.rule==='reference_coverage'))
    return '引用覆盖检查需要声明来源交付项（inputItemIds）。如果无需检查来源覆盖，请移除此检查。';
}

export function parseAcceptance(value:unknown):AcceptanceContract {
  if(!object(value) || value.schemaVersion!==1 || !positive(value.revision) ||
    !validIds(value.sourceMessageIds) || !value.sourceMessageIds.length ||
    !Array.isArray(value.items) || !value.items.length || !Array.isArray(value.bindings))
    return bad('验收清单格式无效');
  const items = value.items.map((item):AcceptanceItem=>{
    if(!object(item) || !validId(item.id) || !nonempty(item.description) || (item.role!=='intermediate'&&item.role!=='final') ||
      !validId(item.mediaType) || !positive(item.expectedCount) || (item.production!=='independent'&&item.production!=='batch') ||
      (item.inputItemIds!==undefined&&!validIds(item.inputItemIds)) || !Array.isArray(item.checks))
      return bad('验收交付项格式无效');
    const checks = item.checks.map((check):AcceptanceCheck=>{
      if(!object(check) || !validId(check.id) || !nonempty(check.description)) return bad('验收条件格式无效');
      const {id,description,kind,scope} = check;
      if(kind==='visual' && check.rule===undefined && (scope===undefined||scope==='output'||scope==='sources'))
        return {id,description,kind,...(scope?{scope}:{})};
      if(kind==='structural' && scope===undefined && rules.has(check.rule))
        return {id,description,kind,rule:check.rule as StructuralRule};
      return bad('结构条件必须使用受支持的确定性规则；视觉条件可以指定 output 或 sources 范围');
    });
    if(new Set(checks.map(check=>check.id)).size!==checks.length) return bad('验收条件 ID 重复');
    const {id,description,role,mediaType,expectedCount,production,inputItemIds} = item;
    return {id,description,role,mediaType,expectedCount,production,...(inputItemIds?{inputItemIds}:{}),checks};
  });
  const byId = new Map(items.map(item=>[item.id,item]));
  if(byId.size!==items.length) return bad('交付项 ID 重复');
  const checked = new Set<string>();
  const visiting = new Set<string>();
  const visit = (itemId:string) => {
    if(checked.has(itemId)) return;
    const item = byId.get(itemId);
    if(!item || visiting.has(itemId)) return bad('交付项依赖不存在或形成循环');
    visiting.add(itemId);
    item.inputItemIds?.forEach(visit);
    visiting.delete(itemId);
    checked.add(itemId);
  };
  byId.forEach(item=>visit(item.id));
  const bindings = value.bindings.map((binding):AcceptanceBinding=>{
    if(!object(binding) || !validId(binding.itemId) || !byId.has(binding.itemId) || !validId(binding.nodeId) || !validId(binding.output))
      return bad('交付绑定引用无效');
    const {itemId,nodeId,output,indexes} = binding;
    if(indexes!==undefined && (!Array.isArray(indexes) || !indexes.length ||
      !indexes.every(index=>Number.isSafeInteger(index)&&index>=0) || new Set(indexes).size!==indexes.length))
      return bad('交付绑定的输出序号无效');
    return {itemId,nodeId,output,...(indexes?{indexes}:{})};
  });
  if(new Set(bindings.map(binding=>JSON.stringify([binding.itemId,binding.nodeId,binding.output]))).size!==bindings.length)
    return bad('交付绑定重复');
  return {schemaVersion:1,revision:value.revision,sourceMessageIds:value.sourceMessageIds,items,bindings};
}

export function isPaidImageNode(node:WorkflowNode) {
  return paidImageTypes.has(node.type) || node.type==='generate';
}

function knownImageCount(node:WorkflowNode):number|undefined {
  if(!Object.hasOwn(imageInputs,node.type)) return undefined;
  const count = node.type==='image.generate' ? node.data.config?.count??1 : 1;
  return positive(count) ? count : 0;
}

export function bindingIssue(contract:AcceptanceContract, binding:AcceptanceBinding, graph:Workflow):string|undefined {
  const node = graph.nodes.find(node=>node.id===binding.nodeId);
  const item = contract.items.find(item=>item.id===binding.itemId)!;
  if(!node) return '交付绑定的节点不存在';
  const count = knownImageCount(node);
  if(count!==undefined && (binding.output!=='images' || item.mediaType!=='image')) return '交付绑定与已知节点输出类型不一致';
  if(count!==undefined && (!count || binding.indexes?.some(index=>index>=count))) return '交付绑定序号超出节点配置的输出数量';
  if(item.production==='independent' && ((count!==undefined&&count!==1) || contract.bindings.some(other=>other.nodeId===node.id&&other.itemId!==item.id)))
    return '独立交付项必须使用自己的单张制作节点，不能共享批量输出';
  if(item.production==='independent' && isPaidImageNode(node)) {
    const prompt=node.data.inputsValues?.prompt;
    if(!(prompt?.type==='ref'||((prompt?.type==='constant'||prompt?.type==='template')&&nonempty(prompt.content))||
      (!prompt&&nonempty(node.data.prompt)))) return '独立交付节点必须绑定自己的提示词输入';
  }
}

export function itemCountIssue(contract:AcceptanceContract, item:AcceptanceItem, graph:Workflow):string|undefined {
  const bindings = contract.bindings.filter(binding=>binding.itemId===item.id);
  const counts = bindings.map(binding=>{
    const node = graph.nodes.find(node=>node.id===binding.nodeId);
    return binding.indexes?.length ?? (node && knownImageCount(node));
  });
  if(counts.length && counts.every((count):count is number=>count!==undefined) &&
    counts.reduce((total,count)=>total+count,0)!==item.expectedCount) return '交付绑定的计划输出数量与验收数量不一致';
}

export function assetIds(value:unknown):string[] {
  if(Array.isArray(value)) return value.flatMap(assetIds);
  return object(value) && typeof value.assetId==='string' ? [value.assetId] : object(value) ? Object.values(value).flatMap(assetIds) : [];
}

export function selectedOutput(binding:AcceptanceBinding, outputs:Record<string,unknown>|undefined):unknown[] {
  const output = outputs?.[binding.output];
  if(output===undefined || output===null) return [];
  const values = Array.isArray(output) ? output : [output];
  return binding.indexes ? binding.indexes.map(index=>values[index]) : values;
}

function materialFields(node:WorkflowNode) {
  const inputs = node.data.inputsValues??{};
  return Object.hasOwn(imageInputs,node.type) ? imageInputs[node.type] : Object.keys(inputs).filter(key=>key!=='prompt');
}

function materialValues(node:WorkflowNode):InputValue[] {
  const inputs = node.data.inputsValues??{};
  return materialFields(node).flatMap(key=>{
    const input = inputs[key];
    return input?.type==='collection' ? input.content : input ? [input] : [];
  });
}

export function executedMaterialIds(node:WorkflowNode, resolved:Record<string,unknown>):string[] {
  return materialFields(node).flatMap(field=>assetIds(resolved[field]));
}

type OutputLookup = (nodeId:string)=>Record<string,unknown>|undefined;

function resolveReference([nodeId,...path]:string[],lookup:OutputLookup):unknown {
  let selected:unknown = lookup(nodeId);
  for(const key of path) {
    if(Array.isArray(selected)){
      const index=workflowArrayIndex(key);
      if(index===undefined)return undefined;
      selected=selected[index];
    }
    else if(object(selected) && Object.hasOwn(selected,key)) selected = selected[key];
    else return undefined;
  }
  return selected;
}

function templateJson(value:unknown):string {
  // Matches the executor's JSON formatting for non-string template substitutions.
  if(Array.isArray(value)) return '['+value.map(templateJson).join(', ')+']';
  if(object(value)) return '{'+Object.entries(value).map(([key,child])=>JSON.stringify(key)+': '+templateJson(child)).join(', ')+'}';
  return JSON.stringify(value);
}

export function resolveTemplate(template:string,lookup:OutputLookup):string|undefined {
  let unresolved = false;
  const rendered=template.replace(templateReferencePattern,(_match,nodeId:string,path:string)=>{
    const value=resolveReference([nodeId,...path.split('.')],lookup);
    if(value===undefined) { unresolved=true;return ''; }
    return typeof value==='string'?value:templateJson(value);
  });
  return unresolved?undefined:rendered;
}

export function resolveInput(value:InputValue,lookup:OutputLookup):unknown {
  if(value.type==='constant') return value.content;
  if(value.type==='ref') return resolveReference(value.content,lookup);
  if(value.type==='template') return resolveTemplate(value.content,lookup);
  const members=value.content.map(member=>resolveInput(member,lookup));
  return members.includes(undefined)?undefined:members.flat();
}

export function currentInputsMatch(node:WorkflowNode, record:NodeRun, lookup:OutputLookup) {
  for(const [key,value] of Object.entries(node.data.inputsValues??{})) {
    const current=resolveInput(value,lookup);
    if(current===undefined||!isDeepStrictEqual(record.inputs[key],current)) return false;
  }
  for(const [key,value] of Object.entries(node.data.config??{})) {
    if(typeof value!=='string') continue;
    const rendered=resolveTemplate(value,lookup);
    if(rendered===undefined || (value!==rendered && record.config?.[key]!==rendered)) return false;
  }
  return true;
}

export function deliveryRecords(task:Task, records:NodeRun[], assets:Asset[]) {
  const byAsset = new Map(assets.filter(asset=>asset.taskId===task.id).map(asset=>[asset.id,asset]));
  const projected=canvasState(task,assets,records,[]);
  const byNode=projected.latest;
  const nodes = new Map(task.graph.nodes.map(node=>[node.id,node]));
  const current = new Map<string,boolean>();
  const effectiveOutputs=(id:string)=>projected.effective[id];
  function outputMatchesSelection(binding:AcceptanceBinding) {
    return isDeepStrictEqual(selectedOutput(binding,byNode.get(binding.nodeId)?.outputs),selectedOutput(binding,effectiveOutputs(binding.nodeId)));
  }
  function isCurrent(nodeId:string):boolean {
    const known = current.get(nodeId);
    if(known!==undefined) return known;
    // Guards against circular resolution in historical execution records.
    current.set(nodeId,false);
    const record = byNode.get(nodeId);
    const node = nodes.get(nodeId);
    if(!node || !record || record.stale || record.status!=='succeeded') return false;
    const valid = executedMaterialIds(node,record.inputs).every(id=>byAsset.has(id)) &&
      currentInputsMatch(node,record,id=>isCurrent(id)?effectiveOutputs(id):undefined);
    current.set(nodeId,valid);
    return valid;
  }
  function currentAssets(binding:AcceptanceBinding):Asset[] {
    if(!isCurrent(binding.nodeId)) return [];
    const node = nodes.get(binding.nodeId)!;
    const outputs = effectiveOutputs(binding.nodeId);
    const configuredCount = knownImageCount(node);
    if(configuredCount!==undefined && !Array.isArray(outputs?.[binding.output])) return [];
    const selected = selectedOutput(binding,outputs);
    const requiredCount = binding.indexes?.length ?? configuredCount ?? selected.length;
    if(!requiredCount || selected.length!==requiredCount) return [];
    const found = selected.flatMap(value=>
      object(value)&&typeof value.assetId==='string'?byAsset.get(value.assetId)??[]:[]);
    return found.length===requiredCount && new Set(found.map(asset=>asset.id)).size===requiredCount ? found : [];
  }
  return {byAsset,byNode,isCurrent,currentAssets,outputMatchesSelection};
}

export function inputCoverageIssue(contract:AcceptanceContract, item:AcceptanceItem, node:WorkflowNode, graph:Workflow,
  lookup:(binding:AcceptanceBinding)=>Asset[] = ()=>[]):string|undefined {
  const inputs = materialValues(node);
  const missing = item.inputItemIds?.find(inputId=>{
    const sourceItem = contract.items.find(source=>source.id===inputId)!;
    const bindings = contract.bindings.filter(binding=>binding.itemId===inputId);
    if(itemCountIssue(contract,sourceItem,graph)) return true;
    return !bindings.length || !bindings.every(binding=>{
      if(bindingIssue(contract,binding,graph)) return false;
      const refs = inputs.filter((value):value is RefValue=>value.type==='ref'&&value.content[0]===binding.nodeId&&value.content[1]===binding.output);
      if(refs.some(ref=>ref.content.length===2)) return true;
      const outputs = lookup(binding);
      const constantIds = inputs.flatMap(value=>value.type==='constant'?assetIds(value.content):[]);
      const sourceNode = graph.nodes.find(candidate=>candidate.id===binding.nodeId);
      const count = (sourceNode && knownImageCount(sourceNode)) ?? outputs.length;
      const selected = binding.indexes??Array.from({length:Math.min(count,refs.length)},(_,index)=>index);
      if(selected.length && (binding.indexes || count===selected.length) &&
        selected.every(index=>refs.some(ref=>ref.content.length===3&&ref.content[2]===String(index)))) return true;
      return !!outputs.length && outputs.every(output=>constantIds.includes(output.id));
    });
  });
  return missing ? `节点实际素材输入缺少交付项 ${missing}` : undefined;
}

export function requirementMessages(task:Task, goals:Goal[], runs:Run[], goal:Goal):Message[] {
  const lineage = new Set<string>([goal.id]);
  let parentId = goal.continuedFromGoalId;
  while(parentId && !lineage.has(parentId)) {
    const parent = goals.find(candidate=>candidate.id===parentId);
    if(!parent) break;
    lineage.add(parent.id);
    parentId = parent.continuedFromGoalId;
  }
  const eligible = new Set(runs.filter(run=>run.operation==='chat'&&run.goalId&&lineage.has(run.goalId)).map(run=>run.id));
  return task.messages.filter(message=>message.role==='user'&&message.runId&&eligible.has(message.runId));
}

export function currentChat(task:Task, runs:Run[], goal:Goal, run:Run):Message|undefined {
  if(run.status!=='running'||run.operation!=='chat'||run.goalId!==goal.id||run.cancelRequestedAt) return;
  const latest = requirementMessages(task,[],runs,goal).at(-1);
  return latest?.runId===run.id ? latest : undefined;
}

export function applyAcceptance(workspace:Workspace, task:Task, runs:Run[], run:Run, value:unknown, continuedFrom:unknown) {
  const goal = workspace.goal!;
  const chat = currentChat(task,runs,goal,run);
  const previous = goal.acceptance;
  if(continuedFrom!==undefined && continuedFrom!==goal.continuedFromGoalId) {
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','历史来源必须由用户发送消息时明确选择，工具不能事后补写或修改',409);
  }
  if(value===undefined) return;
  const contract = parseAcceptance(value);
  if(isDeepStrictEqual(previous,contract)) return;
  if(run.status!=='running') fail('ACCEPTANCE_AUTHORITY_REQUIRED','修改验收清单需要正在运行的对话',409);
  if(contract.revision!==(previous?.revision??0)+1) fail('ACCEPTANCE_REVISION_CONFLICT','验收版本已变化',409);
  const eligible = requirementMessages(task,workspace.goals,runs,goal);
  const requiredSources = [goal.parentRunId];
  for(let ancestorId=goal.continuedFromGoalId;ancestorId;) {
    const ancestor = workspace.goals.find(candidate=>candidate.id===ancestorId);
    if(!ancestor) break;
    requiredSources.push(ancestor.parentRunId);
    ancestorId = ancestor.continuedFromGoalId;
  }
  if(contract.sourceMessageIds.some(id=>!eligible.some(message=>message.id===id)) ||
    requiredSources.some(runId=>!eligible.some(message=>message.runId===runId&&contract.sourceMessageIds.includes(message.id))))
    return bad('需求来源必须包含目标原始用户消息，且只引用当前目标或已声明历史目标的用户消息');
  const substantive = !previous || !isDeepStrictEqual(previous.items,contract.items) ||
    !isDeepStrictEqual(previous.sourceMessageIds,contract.sourceMessageIds);
  if(run.operation==='delegate' && substantive) fail('ACCEPTANCE_AUTHORITY_REQUIRED','专家不能修改主目标需求',409);
  if(previous && substantive && (!chat || previous.sourceMessageIds.includes(chat.id) || !contract.sourceMessageIds.includes(chat.id)))
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','需求变更需要新的真实用户对话和来源消息',409);
  if(previous && !chat && previous.bindings.some(binding=>!contract.bindings.some(next=>isDeepStrictEqual(next,binding))))
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','接续运行只能补齐交付绑定',409);
  if(!previous && (run.status!=='running'||(!chat&&run.operation!=='resume')))
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','当前运行不能创建验收清单',409);
  for(const item of contract.items) {
    const issue = referenceCoverageDeclarationIssue(item);
    if(issue) return bad(`交付项 ${item.id}：${issue}`);
  }
  for(const binding of contract.bindings) {
    const issue = bindingIssue(contract,binding,task.graph);
    if(issue) return bad(issue);
  }
  goal.acceptance = contract;
  event(workspace,task.id,'goal.acceptance_updated',{previous,acceptance:contract},{goalId:goal.id,runId:run.id});
  goal.updatedAt=now();
}

export function executionWithAncestors(graph:Workflow,run:Run,reused:Record<string,unknown>={}) {
  const scoped = new Set(executionNodeIds(run,graph));
  if(run.canvasAction&&run.targetNodeIds)return scoped;
  // The executor may produce a missing upstream result before the selected node.
  const parents = [...scoped];
  for(const target of parents) for(const edge of graph.edges) {
    if(edge.targetNodeID===target && !Object.hasOwn(reused,edge.sourceNodeID) && !scoped.has(edge.sourceNodeID)) {
      scoped.add(edge.sourceNodeID);
      parents.push(edge.sourceNodeID);
    }
  }
  return scoped;
}

export function admitImageExecution(task:Task, goal:Goal|undefined|null, run:Run, lookup:(binding:AcceptanceBinding)=>Asset[],reused:Record<string,unknown>={}) {
  const scoped = executionWithAncestors(task.graph,run,reused);
  const images = task.graph.nodes.filter(node=>scoped.has(node.id)&&isPaidImageNode(node));
  if(!images.length) return {};
  const contract = goal?.acceptance;
  if(!contract) return fail('ACCEPTANCE_REQUIRED','自动图片执行需要先保存交付验收清单',409);
  for(const node of images) {
    const bindings = contract.bindings.filter(binding=>binding.nodeId===node.id);
    if(!bindings.length) return fail('ACCEPTANCE_BINDING_REQUIRED',`图片节点 ${node.id} 缺少交付绑定`,409);
    for(const binding of bindings) {
      const item = contract.items.find(item=>item.id===binding.itemId)!;
      const issue = bindingIssue(contract,binding,task.graph) ?? itemCountIssue(contract,item,task.graph) ??
        inputCoverageIssue(contract,item,node,task.graph,lookup);
      if(issue) return fail('INVALID_ACCEPTANCE_BINDING',issue,409);
    }
  }
  return {acceptanceRevision:contract.revision,imageNodeIds:images.map(node=>node.id)};
}
