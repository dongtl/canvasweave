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
function bad(path:string,code:string,message:string):never {
  throw new ApiError(400,'INVALID_ACCEPTANCE',message,{fieldErrors:[{path:`acceptance${path?'.'+path:''}`,code,message}]});
}
const validId = (value:unknown):value is string => typeof value==='string' && value.length<=128 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
const positive = (value:unknown):value is number => Number.isSafeInteger(value) && Number(value)>0;

function requiredId(value:unknown,path:string):string {
  return validId(value)?value:bad(path,'invalid_id','请使用有效的 ID，长度不超过 128，仅允许字母、数字及后续的 _ . : -。');
}

function duplicate(value:unknown,seen:Set<unknown>,path:string) {
  if(seen.has(value)) bad(path,'duplicate_entry','同一清单内不能重复填写这个值。');
  seen.add(value);
}

function requiredIds(value:unknown,path:string,requireEntry=false):string[] {
  if(!Array.isArray(value)) return bad(path,'array_required','请提供数组。');
  if(requireEntry&&!value.length) return bad(path,'nonempty_array_required','请提供至少一项。');
  const seen=new Set<unknown>();
  return value.map((entry,index)=>{
    const field=`${path}[${index}]`;
    const id=requiredId(entry,field);
    duplicate(id,seen,field);
    return id;
  });
}

export function referenceCoverageDeclarationIssue(item:AcceptanceItem):string|undefined {
  if(!item.inputItemIds?.length && item.checks.some(check=>check.kind==='structural'&&check.rule==='reference_coverage'))
    return '引用覆盖检查需要声明来源交付项（inputItemIds）。如果无需检查来源覆盖，请移除此检查。';
}

export function parseAcceptance(value:unknown):AcceptanceContract {
  if(!object(value)) return bad('','object_required','请提供验收清单对象。');
  if(value.schemaVersion!==1) return bad('schemaVersion','invalid_schema_version','验收清单的 schemaVersion 必须为 1。');
  if(!positive(value.revision)) return bad('revision','positive_integer_required','请提供大于零的安全整数。');
  const sourceMessageIds=requiredIds(value.sourceMessageIds,'sourceMessageIds',true);
  if(!Array.isArray(value.items)) return bad('items','array_required','请提供数组。');
  if(!value.items.length) return bad('items','nonempty_array_required','请提供至少一项。');
  if(!Array.isArray(value.bindings)) return bad('bindings','array_required','请提供数组。');
  const byId=new Map<string,number>();
  const items = value.items.map((item,index):AcceptanceItem=>{
    const path=`items[${index}]`;
    if(!object(item)) return bad(path,'object_required','请提供一个交付项对象。');
    const {description,role,mediaType,expectedCount,production}=item;
    const id=requiredId(item.id,`${path}.id`);
    if(byId.has(id)) return bad(`${path}.id`,'duplicate_entry','交付项 ID 必须唯一。');
    byId.set(id,index);
    if(!nonempty(description)) return bad(`${path}.description`,'nonempty_text_required','请填写非空说明。');
    if(role!=='intermediate'&&role!=='final') return bad(`${path}.role`,'invalid_role','请选择 intermediate 或 final。');
    if(!validId(mediaType)) return bad(`${path}.mediaType`,'invalid_media_type','请填写交付类别 ID，例如 image。文件的 MIME 类型属于素材元数据。');
    if(!positive(expectedCount)) return bad(`${path}.expectedCount`,'positive_integer_required','请提供大于零的安全整数。');
    if(production!=='independent'&&production!=='batch') return bad(`${path}.production`,'invalid_production','请选择 independent 或 batch。');
    const inputItemIds=item.inputItemIds===undefined?undefined:requiredIds(item.inputItemIds,`${path}.inputItemIds`);
    if(!Array.isArray(item.checks)) return bad(`${path}.checks`,'array_required','请提供数组。');
    const seenChecks=new Set<unknown>();
    const checks = item.checks.map((check,checkIndex):AcceptanceCheck=>{
      const field=`${path}.checks[${checkIndex}]`;
      if(!object(check)) return bad(field,'object_required','请提供一个验收条件对象。');
      const id=requiredId(check.id,`${field}.id`);
      duplicate(id,seenChecks,`${field}.id`);
      const {description,kind,scope,rule}=check;
      if(!nonempty(description)) return bad(`${field}.description`,'nonempty_text_required','请填写非空说明。');
      if(kind==='visual') {
        if(rule!==undefined) return bad(`${field}.rule`,'unexpected_rule','视觉条件请省略 rule。');
        if(scope!==undefined&&scope!=='output'&&scope!=='sources')
          return bad(`${field}.scope`,'invalid_scope','请选择 output、sources 或省略 scope。');
        return {id,description,kind,...(scope?{scope}:{})};
      }
      if(kind!=='structural') return bad(`${field}.kind`,'invalid_kind','请选择 structural 或 visual。');
      if(scope!==undefined) return bad(`${field}.scope`,'unexpected_scope','结构条件请省略 scope。');
      if(!rules.has(rule)) return bad(`${field}.rule`,'invalid_rule','请选择受支持的确定性结构规则。');
      return {id,description,kind,rule:rule as StructuralRule};
    });
    return {id,description,role,mediaType,expectedCount,production,...(inputItemIds?{inputItemIds}:{}),checks};
  });
  const checked = new Set<number>();
  const visiting = new Set<number>();
  const visit = (index:number) => {
    if(checked.has(index)) return;
    visiting.add(index);
    items[index].inputItemIds?.forEach((id,inputIndex)=>{
      const path=`items[${index}].inputItemIds[${inputIndex}]`;
      const target=byId.get(id);
      if(target===undefined) return bad(path,'unknown_item','请引用同一验收清单中的交付项。');
      if(visiting.has(target)) return bad(path,'cyclic_dependency','交付项依赖不能形成循环。');
      visit(target);
    });
    visiting.delete(index);
    checked.add(index);
  };
  items.forEach((_,index)=>visit(index));
  const seenBindings=new Set<unknown>();
  const bindings = value.bindings.map((binding,index):AcceptanceBinding=>{
    const path=`bindings[${index}]`;
    if(!object(binding)) return bad(path,'object_required','请提供一个交付绑定对象。');
    const itemId=requiredId(binding.itemId,`${path}.itemId`);
    if(!byId.has(itemId)) return bad(`${path}.itemId`,'unknown_item','请引用同一验收清单中的交付项。');
    const nodeId=requiredId(binding.nodeId,`${path}.nodeId`);
    const output=requiredId(binding.output,`${path}.output`);
    const {indexes}=binding;
    if(indexes!==undefined) {
      const field=`${path}.indexes`;
      if(!Array.isArray(indexes)) return bad(field,'array_required','请提供数组。');
      if(!indexes.length) return bad(field,'nonempty_array_required','请提供至少一项，或省略 indexes。');
      const seenIndexes=new Set<unknown>();
      indexes.forEach((entry,offset)=>{
        const member=`${field}[${offset}]`;
        if(!Number.isSafeInteger(entry)||entry<0) return bad(member,'nonnegative_integer_required','请提供从零开始的安全整数序号。');
        duplicate(entry,seenIndexes,member);
      });
    }
    duplicate(JSON.stringify([itemId,nodeId,output]),seenBindings,path);
    return {itemId,nodeId,output,...(indexes?{indexes}:{})};
  });
  return {schemaVersion:1,revision:value.revision,sourceMessageIds,items,bindings};
}

export function isPaidImageNode(node:WorkflowNode) {
  return paidImageTypes.has(node.type) || node.type==='generate';
}

function knownImageCount(node:WorkflowNode):number|undefined {
  if(!Object.hasOwn(imageInputs,node.type)) return undefined;
  const count = node.type==='image.generate' ? node.data.config?.count??1 : 1;
  return positive(count) ? count : 0;
}

function bindingFieldIssue(contract:AcceptanceContract,binding:AcceptanceBinding,graph:Workflow):
  {field:'mediaType'|'nodeId'|'output'|'indexes';code:string;message:string}|undefined {
  const node = graph.nodes.find(node=>node.id===binding.nodeId);
  const item = contract.items.find(item=>item.id===binding.itemId)!;
  if(!node) return {field:'nodeId',code:'unknown_node',message:'交付绑定的节点不存在'};
  const count = knownImageCount(node);
  if(count!==undefined && binding.output!=='images')
    return {field:'output',code:'binding_output_mismatch',message:'图片节点的交付绑定应使用 images 输出。'};
  if(count!==undefined && item.mediaType!=='image')
    return {field:'mediaType',code:'binding_category_mismatch',message:'图片节点的交付类别应为 image。'};
  if(count!==undefined && (!count || binding.indexes?.some(index=>index>=count)))
    return {field:'indexes',code:'binding_indexes_out_of_range',message:'交付绑定序号超出节点配置的输出数量'};
  if(item.production==='independent' && ((count!==undefined&&count!==1) || contract.bindings.some(other=>other.nodeId===node.id&&other.itemId!==item.id)))
    return {field:'nodeId',code:'independent_binding',message:'独立交付项必须使用自己的单张制作节点，不能共享批量输出'};
  if(item.production==='independent' && isPaidImageNode(node)) {
    const prompt=node.data.inputsValues?.prompt;
    if(!(prompt?.type==='ref'||((prompt?.type==='constant'||prompt?.type==='template')&&nonempty(prompt.content))||
      (!prompt&&nonempty(node.data.prompt))))
      return {field:'nodeId',code:'binding_prompt_required',message:'独立交付节点必须绑定自己的提示词输入'};
  }
}

export function bindingIssue(contract:AcceptanceContract,binding:AcceptanceBinding,graph:Workflow):string|undefined {
  return bindingFieldIssue(contract,binding,graph)?.message;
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
  const unauthorizedSource=contract.sourceMessageIds.findIndex(id=>!eligible.some(message=>message.id===id));
  if(unauthorizedSource!==-1)
    return bad(`sourceMessageIds[${unauthorizedSource}]`,'unauthorized_source','请引用当前目标或已声明历史目标的用户消息。');
  if(requiredSources.some(runId=>!eligible.some(message=>message.runId===runId&&contract.sourceMessageIds.includes(message.id))))
    return bad('sourceMessageIds','original_source_required','需求来源必须包含目标和已声明历史目标的原始用户消息。');
  const substantive = !previous || !isDeepStrictEqual(previous.items,contract.items) ||
    !isDeepStrictEqual(previous.sourceMessageIds,contract.sourceMessageIds);
  if(run.operation==='delegate' && substantive) fail('ACCEPTANCE_AUTHORITY_REQUIRED','专家不能修改主目标需求',409);
  if(previous && substantive && (!chat || previous.sourceMessageIds.includes(chat.id) || !contract.sourceMessageIds.includes(chat.id)))
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','需求变更需要新的真实用户对话和来源消息',409);
  if(previous && !chat && previous.bindings.some(binding=>!contract.bindings.some(next=>isDeepStrictEqual(next,binding))))
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','接续运行只能补齐交付绑定',409);
  if(!previous && (run.status!=='running'||(!chat&&run.operation!=='resume')))
    fail('ACCEPTANCE_AUTHORITY_REQUIRED','当前运行不能创建验收清单',409);
  for(const [index,item] of contract.items.entries()) {
    const issue = referenceCoverageDeclarationIssue(item);
    if(issue) return bad(`items[${index}].inputItemIds`,'coverage_inputs_required',issue);
  }
  for(const [index,binding] of contract.bindings.entries()) {
    const issue = bindingFieldIssue(contract,binding,task.graph);
    if(issue) {
      const path=issue.field==='mediaType'
        ? `items[${contract.items.findIndex(item=>item.id===binding.itemId)}].mediaType`
        : `bindings[${index}].${issue.field}`;
      return bad(path,issue.code,issue.message);
    }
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
