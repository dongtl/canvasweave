import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {AcceptanceBinding, AcceptanceItem, Asset, DeliveryAssignment, DeliveryBatch, DeliveryIssue,
  DeliveryItem, DeliveryOutput, DeliveryReport, DeliverySession, DeliveryStatus, DeliveryVerdict, Goal, ImageIdentity, NodeRun, Run, StructuralRule, Task, WorkflowNode} from './contracts.js';
import {bindingIssue, deliveryRecords, executedMaterialIds, executionWithAncestors, inputCoverageIssue, isPaidImageNode,
  referenceCoverageDeclarationIssue, requirementMessages, selectedOutput} from './acceptance.js';
import {object} from './domain.js';
import {executionEvidence} from './execution-evidence.js';

export interface DeliveryData {
  task:Task; goals:Goal[]; goal:Goal; assets:Asset[]; records:NodeRun[]; runs:Run[];
  semanticRevision:number; sessions:DeliverySession[]; imageRequired:boolean;
  captured?:Map<string,Task['graph']>;
}

export const requirementCheck = {itemId:'__goal__',checkId:'requirement_coverage',
  description:'Compare the full, original user messages against the acceptance contract. Identify omitted or changed requirements.'};
const protocol = 1;
const ruleDescriptions:Record<StructuralRule,string> = {
  media_type:'素材类型符合验收清单',count:'产物数量符合验收清单',independent:'每项有独立制作输入',
  reference_coverage:'实际素材输入覆盖声明的交付项',current_inputs:'产物使用当前有效输入'
};
const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const deliveryRequirementsHash = (requirements:DeliveryReport['requirements']) => hash(requirements);
const unique = <T>(values:T[]) => [...new Set(values)];

function storedHash(asset:Asset):string|undefined {
  const stored = object(asset.metadata.storage)?asset.metadata.storage.sha256:undefined;
  const value = stored??asset.metadata.imageSha256;
  return typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)?value:undefined;
}

export function deliveryImageIdentity(asset:Asset):ImageIdentity|undefined {
  const sourceHash = storedHash(asset);
  return asset.mimeType.startsWith('image/')&&sourceHash?
    {assetId:asset.id,version:asset.version??asset.createdAt,sourceHash}:undefined;
}
const identity=deliveryImageIdentity;

function matchesMedia(output:DeliveryOutput, item:AcceptanceItem):boolean {
  if(item.mediaType==='text' && typeof output.value==='string') return true;
  if(item.mediaType==='document') return output.mimeType?.startsWith('application/')??false;
  if(item.mediaType==='file') return !!output.assetId;
  return output.mimeType===item.mediaType || (output.mimeType?.startsWith(item.mediaType+'/')??false);
}

interface PlannedImage {item:AcceptanceItem;identity:ImageIdentity;sources:ImageIdentity[]}
function makeBatches(planned:PlannedImage[]):DeliveryBatch[] {
  const batches:DeliveryBatch[] = [];
  function add(images:ImageIdentity[]):DeliveryBatch {
    const batch = {id:'batch-'+hash(images).slice(0,24),images,assignments:[]};
    batches.push(batch);
    return batch;
  }
  function assignments(image:PlannedImage,sources:ImageIdentity[],first:boolean):DeliveryAssignment[] {
    return image.item.checks.flatMap(check=>{
      if(check.kind!=='visual') return [];
      const scope = check.scope??(sources.length?'sources':'output');
      if(scope==='sources'?!sources.length:!first) return [];
      return [{itemId:image.item.id,checkId:check.id,description:check.description,outputAssetIds:[image.identity.assetId],
        ...(scope==='sources'?{sourceAssetIds:sources.map(source=>source.assetId)}:{})}];
    });
  }
  for(const image of planned.filter(entry=>entry.sources.length)) {
    for(let start=0;start<image.sources.length;start+=3) {
      const group = image.sources.slice(start,start+3);
      const images = [image.identity,...group];
      const batch = batches.find(batch=>isDeepStrictEqual(batch.images,images))??add(images);
      batch.assignments.push(...assignments(image,group,start===0));
    }
  }
  for(const image of planned.filter(entry=>!entry.sources.length)) {
    const checks = assignments(image,[],true);
    const previousCheck = (batch:DeliveryBatch,check:DeliveryAssignment) =>
      batch.assignments.find(saved=>saved.itemId===check.itemId&&saved.checkId===check.checkId);
    // One output-only verdict can cover several explicit targets already present in this batch.
    const batch = batches.find(batch=>batch.images.some(member=>member.assetId===image.identity.assetId) &&
      checks.every(check=>!previousCheck(batch,check)?.sourceAssetIds))??add([image.identity]);
    for(const check of checks) {
      const previous = previousCheck(batch,check);
      if(previous) previous.outputAssetIds!.push(...check.outputAssetIds!);
      else batch.assignments.push(check);
    }
  }
  batches[0]?.assignments.push(requirementCheck);
  return batches;
}

function reviewVerdict(batches:DeliveryBatch[], session:DeliverySession|undefined, itemId:string, checkId:string) {
  const assigned = batches.filter(batch=>batch.assignments.some(assignment=>assignment.itemId===itemId&&assignment.checkId===checkId));
  const results = assigned.map(batch=>{
    const review = session?.reviews.find(review=>review.batchId===batch.id) ??
      session?.reusedResults?.find(review=>review.batchId===batch.id);
    return review?.results.find(result=>result.itemId===itemId&&result.checkId===checkId);
  });
  const verdict:DeliveryVerdict = results.some(result=>result?.verdict==='failed') ? 'failed'
    : results.length && results.every(result=>result?.verdict==='passed') ? 'passed' : 'not_checked';
  return {verdict,findings:results.flatMap(result=>result?.findings??[])};
}

export function deriveDeliveryReport(data:DeliveryData):DeliveryReport {
  const {task,goal,goals,assets,records,runs,semanticRevision,sessions,imageRequired} = data;
  const contract = goal.acceptance;
  const issues:DeliveryIssue[] = [];
  const requirements = requirementMessages(task,goals,runs,goal)
    .map(message=>({messageId:message.id,text:message.text,...(message.contextRefs?.length?{contextRefs:message.contextRefs}:{})}));
  const requirementsHash = deliveryRequirementsHash(requirements);
  const addIssue = (code:string,message:string,itemId?:string) => {
    issues.push({code,message,...(itemId?{itemId}:{})});
  };
  const {byAsset,byNode,isCurrent,currentAssets,outputMatchesSelection} = deliveryRecords(task,records,assets);
  const scopedRuns = runs.filter(run=>run.goalId===goal.id&&['execute','delegate','generate','export'].includes(run.operation));
  const pending = scopedRuns.some(run=>run.status==='queued'||run.status==='running');
  const unknown = scopedRuns.some(run=>run.status==='unknown');
  const planned:PlannedImage[] = [];
  const structural = new Map<string,Map<string,DeliveryVerdict>>();
  const outputIdentities:unknown[] = [];
  const items:DeliveryItem[] = [];
  if(!contract&&!imageRequired) addIssue('ACCEPTANCE_REQUIRED','尚未保存交付验收清单');
  const missingImage = imageRequired&&!contract?.items.some(item=>item.mediaType==='image');
  if(missingImage) addIssue('IMAGE_ACCEPTANCE_REQUIRED','此目标包含图片制作，验收清单必须包含图片交付项');
  if(pending) addIssue('EXECUTION_PENDING','有执行正在运行或排队');
  if(unknown) addIssue('EXECUTION_UNKNOWN','有执行的结果尚未核实');
  for(const item of contract?.items??[]) {
    const bindings = contract!.bindings.filter(binding=>binding.itemId===item.id);
    const outputs:DeliveryOutput[] = [];
    const checks = new Map<string,DeliveryVerdict>();
    structural.set(item.id,checks);
    const findings:string[] = [];
    let status:DeliveryStatus = 'ready';
    const flag = (code:string,detail:string,next:DeliveryStatus='needs_adjustment') => {
      if(status==='ready'||status==='not_checked') status=next;
      findings.push(detail);addIssue(code,detail,item.id);
    };
    const boundOutputs:Array<{asset:Asset;sourceIds:string[]}> = [];
    const bindingProblems = bindings.flatMap(binding=>bindingIssue(contract!,binding,task.graph)??[]);
    const declarationIssue = referenceCoverageDeclarationIssue(item);
    if(declarationIssue) flag('REFERENCE_COVERAGE_SOURCES_REQUIRED',declarationIssue,'needs_plan');
    if(!bindings.length) flag('BINDING_MISSING','交付项缺少节点输出绑定','needs_plan');
    for(const problem of bindingProblems) flag('BINDING_INVALID',problem,'needs_plan');
    let current = !!bindings.length, referenceCoverage = !!bindings.length&&!declarationIssue;
    for(const binding of bindings) {
      const node = task.graph.nodes.find(node=>node.id===binding.nodeId);
      const record = byNode.get(binding.nodeId);
      if(!node) { current=false;referenceCoverage=false;continue; }
      if(record?.status!=='succeeded') {
        current=false;referenceCoverage=false;
        flag('OUTPUT_UNAVAILABLE','交付输出尚不可用',pending?'waiting_run':record?'needs_adjustment':'needs_plan');
        continue;
      }
      const actual = unique(executedMaterialIds(node,record.inputs));
      const correctInputs = isCurrent(node.id)&&outputMatchesSelection(binding);
      if(!correctInputs) {
        current=false;
        flag('CURRENT_INPUTS','节点或上游素材已变化，当前交付不能复用旧结果');
      }
      const declaredBindings = contract!.bindings.filter(binding=>item.inputItemIds?.includes(binding.itemId));
      const hasCoverage = !inputCoverageIssue(contract!,item,node,task.graph,currentAssets) &&
        declaredBindings.every(binding=>{
          const sources = currentAssets(binding);
          return sources.length && sources.every(asset=>actual.includes(asset.id));
        });
      if(!hasCoverage) {
        referenceCoverage=false;
        flag('REFERENCE_COVERAGE','产物的实际素材输入未覆盖声明的当前源图');
      }
      for(const value of selectedOutput(binding,record.outputs)) {
        if(value===undefined || value===null) continue;
        const output = {nodeId:node.id,output:binding.output};
        const asset = object(value)&&typeof value.assetId==='string'?byAsset.get(value.assetId):undefined;
        if(asset) {
          if((isPaidImageNode(node)||node.type.startsWith('image.')) && asset.nodeId!==node.id) {
            flag('OUTPUT_PROVENANCE','素材与实际输出节点不一致');
          }
          const sourceHash = storedHash(asset);
          outputs.push({...output,assetId:asset.id,version:asset.version??asset.createdAt,mimeType:asset.mimeType,
            ...(sourceHash?{sourceHash}:{})});
          boundOutputs.push({asset,sourceIds:actual});
          continue;
        }
        outputs.push({...output,value});
      }
    }
    const distinctAssets = new Set(outputs.flatMap(output=>output.assetId??[]));
    const count = outputs.length===item.expectedCount && distinctAssets.size===outputs.filter(output=>output.assetId).length;
    const media = !!outputs.length&&outputs.every(output=>matchesMedia(output,item));
    if(bindings.length && outputs.length && !count) flag('OUTPUT_COUNT','交付输出数量或唯一性与验收清单不一致');
    if(bindings.length && outputs.length && !media) flag('MEDIA_TYPE','交付输出素材类型与验收清单不一致');
    if(bindings.length && status==='ready' && !outputs.length) flag('OUTPUT_COUNT','节点没有生成绑定的输出');
    const verified:Record<string,boolean> = {media_type:media,count,independent:item.production==='independent'&&!!bindings.length&&!bindingProblems.length,
      reference_coverage:referenceCoverage,current_inputs:current};
    for(const check of item.checks) if(check.kind==='structural')
      checks.set(check.id,verified[check.rule]?'passed':outputs.length?'failed':'not_checked');
    if(status==='ready' && item.mediaType==='image') {
      const images = boundOutputs.map(({asset,sourceIds})=>{
        const sourceImages = sourceIds.flatMap(id=>{
          const source = byAsset.get(id);
          return source?.mimeType.startsWith('image/')&&id!==asset.id?[source]:[];
        });
        return {identity:identity(asset),sources:sourceImages.map(identity)};
      });
      if(images.some(image=>!image.identity||image.sources.some(source=>!source))) {
        flag('IMAGE_IDENTITY_UNAVAILABLE','输出或实际源图缺少可核对的存储身份','not_checked');
      } else for(const image of images) {
        planned.push({item,identity:image.identity!,sources:image.sources as ImageIdentity[]});
      }
    }
    outputIdentities.push([item.id,outputs,boundOutputs.map(output=>output.sourceIds)]);
    items.push({id:item.id,description:item.description,outputs,checks:[],status,findings});
  }
  const batches = makeBatches(planned);
  const evidence=executionEvidence(data);
  const scopeHash = hash({protocol,goalId:goal.id,acceptanceRevision:contract?.revision??null,semanticRevision,outputIdentities,batches,executionEvidenceHash:hash(evidence)});
  const latest = sessions.filter(candidate=>candidate.goalId===goal.id&&candidate.scopeHash===scopeHash).at(-1);
  const session = latest?.requirementsHash===requirementsHash?latest:undefined;
  if(latest&&!session) addIssue('DELIVERY_REQUIREMENTS_CHANGED','有新的用户消息，之前的审阅不能用于当前交付');
  for(const review of session?.reviews??[]) {
    if(review.notCheckedReason) issues.push({code:'DELIVERY_BATCH_NOT_CHECKED',message:review.notCheckedReason,batchId:review.batchId});
  }
  for(const [index,item] of items.entries()) {
    const definition = contract!.items[index];
    item.checks = definition.checks.map(check => {
      if(check.kind==='visual') {
        const review = reviewVerdict(batches,session,item.id,check.id);
        if(check.scope==='sources'&&review.verdict!=='failed'&&planned.some(image=>image.item.id===item.id&&!image.sources.length))
          return {...check,verdict:'not_checked',systemFindingCode:'ACTUAL_REFERENCE_MISSING',findings:[...review.findings,'至少一张交付图没有可核对的实际参考图']};
        return {...check,...review};
      }
      const verdict = structural.get(item.id)!.get(check.id)!;
      return {...check,description:ruleDescriptions[check.rule],verdict,findings:verdict==='failed'?[...item.findings]:[]};
    });
    if(item.status==='ready') {
      if(item.checks.some(check=>check.verdict==='failed')) item.status='needs_adjustment';
      else if(item.checks.some(check=>check.verdict==='not_checked') ||
        (definition.mediaType==='image'&&!item.outputs.every(output=>batches.some(batch=>
          batch.images.some(image=>image.assetId===output.assetId)&&session?.observations.some(observation=>observation.batchId===batch.id)))))
        item.status=session?.status==='reviewing'?'reviewing':'not_checked';
    }
    for(const check of item.checks.filter(check=>check.kind==='visual'&&check.verdict!=='passed')) {
      item.findings.push(...check.findings);
      if(check.verdict==='failed') addIssue('VISUAL_CHECK_FAILED',check.findings.join('\n'),item.id);
    }
  }
  const coverage = reviewVerdict(batches,session,requirementCheck.itemId,requirementCheck.checkId);
  if(coverage.verdict==='failed') addIssue('REQUIREMENT_COVERAGE',coverage.findings.join('\n'));
  const allBatchesObserved = batches.every(batch=>session?.observations.some(record=>record.batchId===batch.id));
  let status:DeliveryStatus;
  if(pending) status='waiting_run';
  else if(!contract || missingImage || items.some(item=>item.status==='needs_plan')) status='needs_plan';
  else if(unknown || coverage.verdict==='failed' || items.some(item=>item.status==='needs_adjustment')) status='needs_adjustment';
  else if(session?.status==='reviewing') status='reviewing';
  else if((batches.length>0 && (coverage.verdict!=='passed'||!allBatchesObserved)) ||
    items.some(item=>item.status==='not_checked')) status='not_checked';
  else status='ready';
  return {goalId:goal.id,acceptanceRevision:contract?.revision??null,scopeHash,requirementsHash,status,issues,items,batches,requirements,executionEvidence:evidence,...(session?{session}:{})};
}

export function isImageNode(node:WorkflowNode) {
  return isPaidImageNode(node)||node.type.startsWith('image.');
}

export function executionImageNodeIds(graph:Task['graph'],run:Run,reused:Record<string,unknown>={}):string[] {
  const nodeIds = executionWithAncestors(graph,run,reused);
  return graph.nodes.filter(node=>nodeIds.has(node.id)&&isImageNode(node)).map(node=>node.id);
}

export function hasGoalImageExecution(task:Task, goal:Goal, runs:Run[], captured:Map<string,Task['graph']>) {
  // An unrelated image node on the same canvas does not convert ordinary chat into a delivery.
  return runs.some(run=>{
    if(run.goalId!==goal.id) return false;
    if(run.operation==='generate') return true;
    if(run.operation!=='execute') return false;
    return executionImageNodeIds(captured.get(run.id)??task.graph,run).length>0;
  });
}

/** Explicit continuation preserves declared image delivery; unrelated discussion does not gain it. */
export function goalImageWorkRequired(task:Task,goal:Goal,goals:Goal[],runs:Run[],captured:Map<string,Task['graph']>,events:Array<{goalId?:string;type:string}>):boolean {
  const seen=new Set<string>();let current:Goal|undefined=goal;
  while(current&&!seen.has(current.id)) {
    seen.add(current.id);
    if(current.acceptance?.items.some(item=>item.mediaType==='image'||item.mediaType.startsWith('image/'))||
      events.some(e=>e.goalId===current!.id&&e.type==='goal.image_work_declared')||hasGoalImageExecution(task,current,runs,captured))return true;
    const parent:string|undefined=current.continuedFromGoalId;current=parent?goals.find(g=>g.id===parent):undefined;
  }
  return false;
}
