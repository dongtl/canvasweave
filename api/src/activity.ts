import type {Asset,ActivityDetail,ActivityIssue,ActivityOutput,ActivitySource,ActivityStage,ActivityStatus,ConversationEvent,DeliveryReport,ExecutionFailure,Goal,NodeRun,Run,Task,TaskEvent,Workflow} from './contracts.js';
import {redactDiagnostic,redactActivityContent} from './activity-redaction.js';
export {redactDiagnostic} from './activity-redaction.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {goalImageWorkRequired} from './delivery.js';
import {deliveryRecords,isPaidImageNode,referenceCoverageDeclarationIssue} from './acceptance.js';
import {projectGoal,successfulFinalReply} from './conversation-state.js';
import {nodeResultIsStale,semanticAncestors} from './workflow-staleness.js';
import {canonical} from './canvas-updates.js';
import {isExecutionFailure} from './execution-failure.js';
import {graphEditTools} from './graph-edit-evidence.js';

export interface ActivityClosure {closedAt:string;goal:Goal;graph:Workflow;delivery?:DeliveryReport;projectedPlan?:Goal['plan']}
export interface ActivityData {task:Task;goals:Goal[];currentGoalId?:string;runs:Run[];records:NodeRun[];assets:Asset[];events:ConversationEvent[];workspaceEvents:TaskEvent[];reports:Record<string,DeliveryReport>;closures?:Record<string,ActivityClosure>;captured?:Map<string,Workflow>}
export const executionEvidenceScope=(run:Pick<Run,'scope'|'nodeId'>)=>createHash('sha256').update('run_nodes\0'+(run.scope??'all')+'\0'+(run.nodeId??'')).digest('hex');
function associated(data:ActivityData,run:Run,goal?:Goal,root?:Run):boolean {
  const seen=new Set<string>();let candidate:Run|undefined=run;
  while(candidate&&!seen.has(candidate.id)) {
    seen.add(candidate.id);
    if(goal&&candidate.goalId) return candidate.goalId===goal.id;
    if(goal&&candidate.id===goal.parentRunId)return true;
    if(root&&candidate.id===root.id)return true;
    candidate=data.runs.find(r=>r.id===candidate!.parentRunId);
  }
  return false;
}
export function activityGroups(data:ActivityData):Array<{goal?:Goal;legacyRun?:Run}> {
  const goals=[...new Map(data.goals.map(g=>[g.id,g])).values()];
  const legacy=data.runs.filter(r=>!goals.some(g=>associated(data,r,g)));
  return [...goals.map(goal=>({goal})),...legacy.filter(r=>!legacy.some(p=>p.id===r.parentRunId)).map(legacyRun=>({legacyRun}))];
}
function assetIds(value:unknown):string[] {
  if(!value||typeof value!=='object')return [];
  if(Array.isArray(value))return value.flatMap(assetIds);
  const data=value as Record<string,unknown>;
  return [...(typeof data.assetId==='string'?[data.assetId]:[]),...Object.values(data).flatMap(v=>typeof v==='object'?assetIds(v):[])];
}
const toolIssueId=(event:ConversationEvent)=>event.toolCallId?`tool:${event.runId}:${event.toolCallId}`:event.id;
export function projectToolIssues(events:ConversationEvent[],runs:Run[]):ActivityIssue[] {
  const runIds=new Set(runs.map(r=>r.id));const relevant=events.filter(e=>runIds.has(e.runId));
  const failures=new Map<string,ConversationEvent>();
  for(const e of relevant.filter(e=>e.type==='tool.failed')) {
    const key=toolIssueId(e);const previous=failures.get(key);
    if(!previous||e.problem)failures.set(key,e);
  }
  return [...failures].map(([id,e])=>{
    const resolution=e.problem?.submission==='not_sent'&&relevant.find(next=>next.type==='tool.completed'&&next.toolName===e.toolName&&
      (next.toolName==='run_nodes'||graphEditTools.has(String(next.toolName))&&!!next.commandId)&&next.sequence>e.sequence&&e.toolCallId&&next.resolutionScope===e.problem?.scope&&
      (next.runId===e.runId&&next.resolvesToolCallIds?.includes(e.toolCallId)||next.resolvesToolCalls?.some(ref=>ref.runId===e.runId&&ref.toolCallId===e.toolCallId)));
    const known=!!e.problem&&e.problem.code!=='TOOL_FAILED';
    return {id,code:e.problem?.code??'HISTORICAL_REASON_MISSING',message:redactDiagnostic(e.problem?.message??'该历史工具记录未保存具体失败原因，无法确认当时的处理经过。'),
      state:resolution?'resolved':known?'open':'unconfirmed',submission:e.problem?.submission??'unknown',phase:e.problem?.submission==='not_sent'?'preflight':'execution',runId:e.runId,toolCallId:e.toolCallId,toolName:e.toolName,createdAt:e.createdAt,
      ...(resolution?{resolution:graphEditTools.has(String(e.toolName))?'同一工具对相同节点与字段的后续修改已保存，尚未代表执行成功，原记录保留。':'后续同范围的提交已通过执行前校验，原记录保留。'}:{}),
      ...(e.problem?.details?{details:e.problem.details}:{}),needsUserAction:false};
  });
}

const beforeClosure=(time:string,closure?:ActivityClosure)=>!closure||Date.parse(time)<=Date.parse(closure.closedAt);
const rejectedByProvider=(failure?:ExecutionFailure)=>failure?.category==='provider'&&failure.code==='PROVIDER_REQUEST_REJECTED';
const uncertainFailure=(failure?:ExecutionFailure)=>failure?.submission==='unknown'||failure?.category==='submission_unknown'||failure?.recovery==='verify';

function nodeRecoveryEvidence(data:ActivityData,runs:Run[],closure?:ActivityClosure) {
  const byRun=new Map(data.runs.map(run=>[run.id,run]));
  const ownRuns=new Set(runs.map(run=>run.id));
  const task=closure?{...data.task,graph:closure.graph,imageSelections:undefined}:data.task;
  const assets=data.assets.filter(asset=>beforeClosure(asset.createdAt,closure));
  const records=data.records.filter(record=>record.taskId===task.id&&beforeClosure(record.finishedAt??record.startedAt,closure))
    .sort((a,b)=>Date.parse(a.startedAt)-Date.parse(b.startedAt)).map(record=>{
      if(!closure)return record;
      const captured=data.captured?.get(record.runId);
      return {...record,stale:!captured||nodeResultIsStale(captured,task.graph,record.nodeId)};
    });
  const {byAsset,byNode,isCurrent,outputMatchesSelection}=deliveryRecords(task,records,assets);

  return (nodeId:string,failedAt:string):'executed'|'reused'|undefined=>{
    const candidate=byNode.get(nodeId);
    const node=task.graph.nodes.find(node=>node.id===nodeId);
    if(!candidate||!node||!isCurrent(nodeId))return;
    const admissible=(record:NodeRun)=>{
      const run=byRun.get(record.runId);
      const captured=run&&data.captured?.get(run.id);
      const startedAt=Date.parse(record.startedAt);
      return !!(run&&run.taskId===task.id&&captured&&ownRuns.has(run.id)&&record.status==='succeeded'&&record.finishedAt&&
        startedAt>=Date.parse(run.createdAt)&&Date.parse(record.finishedAt)>=startedAt&&
        record.nodeType===node.type&&record.definitionVersion===(node.definitionVersion??1)&&
        !record.stale&&!nodeResultIsStale(captured,task.graph,nodeId));
    };
    const startedAt=Date.parse(candidate.startedAt);
    if(!admissible(candidate)||!(startedAt>Date.parse(failedAt)))return;

    const outputs=Object.entries(candidate.outputs??{});
    if(!outputs.some(([,value])=>value!=null&&(!Array.isArray(value)||value.length))||
      outputs.some(([output])=>!outputMatchesSelection({itemId:'',nodeId,output})))return;
    const frozenOutputs=closure?.delivery?.items.flatMap(item=>item.outputs.filter(output=>output.nodeId===nodeId))??[];
    if(frozenOutputs.some(output=>{
      const value=candidate.outputs?.[output.output];
      if(output.assetId) {
        const asset=byAsset.get(output.assetId);
        return !asset||!assetIds(value).includes(asset.id)||(output.version!==undefined&&output.version!==(asset.version??asset.createdAt));
      }
      return !isDeepStrictEqual(output.value,value)&&!(Array.isArray(value)&&value.some(item=>isDeepStrictEqual(item,output.value)));
    }))return;
    // A cache hit is a new successful attempt. Its output still needs an independently recorded producer.
    const possibleOrigins=candidate.inputHash?records.filter(prior=>prior.status==='succeeded'&&prior.nodeId===nodeId&&prior.finishedAt&&
      Date.parse(prior.startedAt)<startedAt&&Date.parse(prior.finishedAt)<=startedAt&&
      prior.inputHash===candidate.inputHash&&isDeepStrictEqual(prior.outputs,candidate.outputs)):[];
    if(isPaidImageNode(node)) {
      const images=candidate.outputs?.images;
      if(!Array.isArray(images)||!images.length)return;
      const producedBy=(producer:NodeRun)=>images.every(image=>{
        const asset=byAsset.get(image?.assetId);
        if(!asset||asset.kind!=='generated'||asset.nodeId!==nodeId||image.version!==asset.version)return false;
        const origin=(asset.metadata.executionEvidence as {nodeRunId?:string}|undefined)?.nodeRunId??asset.metadata.nodeRunId;
        if(origin!==undefined&&origin!==producer.id)return false;
        // Older uploads lacked an attempt ID. The recorded asset version and its creation time still distinguish reuse.
        const originStartedAt=Date.parse(producer.startedAt);
        const assetCreatedAt=Date.parse(asset.createdAt);
        return assetCreatedAt>=originStartedAt&&(producer===candidate||assetCreatedAt<=startedAt)&&
          !records.some(prior=>prior.nodeId===nodeId&&Date.parse(prior.startedAt)<originStartedAt&&assetIds(prior.outputs).includes(asset.id));
      });
      if(producedBy(candidate))return 'executed';
      if(possibleOrigins.some(prior=>admissible(prior)&&producedBy(prior)))return 'reused';
      return;
    }
    if(!possibleOrigins.length)return 'executed';
    if(admissible(possibleOrigins[0]))return 'reused';
  };
}

function delegateRecovered(run:Run,runs:Run[],closure?:ActivityClosure):boolean {
  if(run.operation!=='delegate'||run.status!=='failed'||!run.agentTaskId||!run.goalId)return false;
  const latest=runs.filter(other=>other.operation==='delegate'&&other.taskId===run.taskId&&other.goalId===run.goalId&&
    other.agentTaskId===run.agentTaskId).sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt)).at(-1);
  // A delegate run can become succeeded only after its specialist result is saved and accepted.
  return !!latest&&latest.status==='succeeded'&&Date.parse(latest.createdAt)>Date.parse(run.updatedAt)&&
    Date.parse(latest.updatedAt)>=Date.parse(latest.createdAt)&&beforeClosure(latest.updatedAt,closure);
}

function eventIssues(data:ActivityData,runs:Run[],goal?:Goal,closure?:ActivityClosure) {
  const events=data.events.filter(event=>beforeClosure(event.createdAt,closure));
  const issues=projectToolIssues(events,runs);
  const byRun=new Map<string,NodeRun[]>();
  for(const record of data.records) {
    if(record.taskId!==data.task.id||!beforeClosure(record.startedAt,closure))continue;
    const records=byRun.get(record.runId)??[];
    records.push(record);byRun.set(record.runId,records);
  }
  let recoverNode:ReturnType<typeof nodeRecoveryEvidence>|undefined;
  let unresolvedSubmission=false,failed=false,executionFailed=false;
  for(const run of runs) {
    const records=(byRun.get(run.id)??[]).filter(record=>record.status==='failed'||record.status==='unknown');
    const attempts:Array<NodeRun|undefined>=records.length?records:[undefined];
    if(run.status==='unknown'&&records.length&&!records.some(record=>record.status==='unknown'||uncertainFailure(record.failure)))attempts.push(undefined);
    for(const record of attempts) {
      const failure=isExecutionFailure(record?.failure)?record.failure:isExecutionFailure(run.failure)&&
        (!record||!run.failure.nodeId||record.nodeId===run.failure.nodeId)?run.failure:undefined;
      const submissionUnknown=record?.status==='unknown'||(!record&&run.status==='unknown')||uncertainFailure(failure)||
        record?.modelReceipt?.submission==='unknown'||(record?.modelReceipt?.submission==='sent'&&!rejectedByProvider(failure));
      if(!record&&run.status!=='failed'&&!submissionUnknown)continue;
      const nodeId=record?.nodeId??failure?.nodeId??run.nodeId;
      const matchesFailureNode=!failure?.nodeId||failure.nodeId===nodeId;
      const knownFailure=failure&&(failure.submission==='local'||failure.submission==='not_sent'||rejectedByProvider(failure));
      let resolution:string|undefined;
      if(!submissionUnknown) {
        if(nodeId&&matchesFailureNode&&knownFailure) {
          const result=(recoverNode??=nodeRecoveryEvidence(data,runs,closure))(nodeId,record?.finishedAt??run.updatedAt);
          if(result==='executed')resolution='同一任务的此节点随后已成功产出当前结果，原失败记录保留。';
          if(result==='reused')resolution='此节点随后成功选用了仍适用的已有结果，原失败记录保留。';
        }else if(!nodeId&&(!failure||knownFailure)&&delegateRecovered(run,runs,closure))
          resolution='同一专家任务随后成功完成，原失败记录保留。';
      }
      if(submissionUnknown)unresolvedSubmission=true;
      else if(!resolution){
        failed=true;
        if(nodeId||!['chat','resume'].includes(run.operation))executionFailed=true;
      }
      issues.push({id:record?.id??run.id,code:failure?.code??(submissionUnknown?'REQUEST_UNCONFIRMED':'EXECUTION_FAILED'),
        message:redactDiagnostic(failure?.message??record?.error??run.error??(submissionUnknown?'请求结果尚未确认，请先核实已有产物与请求记录。':'执行未完成，历史记录未提供具体原因。')),
        state:resolution?'resolved':submissionUnknown||failure?'open':'unconfirmed',submission:submissionUnknown?'unknown':failure?.submission??'unknown',
        phase:failure?.phase==='validation'?'preflight':'execution',runId:run.id,nodeId,createdAt:record?.startedAt??run.createdAt,
        ...(resolution?{resolution}:{}),needsUserAction:!resolution&&(submissionUnknown||failure?.recovery==='human')});
    }
  }
  if(!unresolvedSubmission&&!closure&&goal&&goal.id===data.currentGoalId) {
    const pending=data.runs.filter(run=>run.taskId===data.task.id&&run.status==='unknown'&&run.dispatchUnconfirmed===true);
    if(pending.length) {
      const runIds=new Set(runs.map(run=>run.id));
      const fence=events.filter(event=>runIds.has(event.runId)&&event.type==='tool.failed'&&event.toolName==='run_nodes'&&
        event.problem?.code==='EXECUTION_UNCONFIRMED'&&event.problem.submission==='unknown'&&
        pending.some(run=>Date.parse(run.createdAt)<=Date.parse(event.createdAt))).at(-1);
      const issue=fence&&issues.find(issue=>issue.id===toolIssueId(fence)&&issue.code===fence.problem?.code&&issue.submission==='unknown');
      if(issue){issue.needsUserAction=true;unresolvedSubmission=true;}
    }
  }
  return {issues,unresolvedSubmission,failed,executionFailed};
}
function outputsFor(data:ActivityData,runs:Run[],report?:DeliveryReport,goal?:Goal):ActivityOutput[] {
  const role=(id:string)=>goal?.acceptance?.items.find(i=>i.id===id)?.role;
  const ordered=[...(report?.items??[])].sort((a,b)=>(role(a.id)==='final'?0:1)-(role(b.id)==='final'?0:1));
  const reported=new Set(ordered.flatMap(item=>item.outputs.flatMap(o=>o.assetId?[o.assetId]:[])));
  const ids=new Set([...reported,...data.records.filter(n=>runs.some(r=>r.id===n.runId)).sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).flatMap(n=>assetIds(n.outputs)).filter(id=>reported.has(id)||data.assets.find(a=>a.id===id)?.kind!=='source')]);
  const files:ActivityOutput[]=[...ids].map(id=>{
    const asset=data.assets.find(a=>a.id===id);
    const item=report?.items.find(i=>i.outputs.some(o=>o.assetId===id));
    const bound=item?.outputs.find(o=>o.assetId===id);
    const record=data.records.find(n=>n.id===((asset?.metadata.executionEvidence as {nodeRunId?:string}|undefined)?.nodeRunId??asset?.metadata.nodeRunId))??data.records.find(n=>runs.some(r=>r.id===n.runId)&&assetIds(n.outputs).includes(id));
    return {id,kind:'file',assetId:id,recordId:record?.id,version:bound?.version??asset?.version??asset?.createdAt??'未记录',filename:asset?.filename??'文件不可用',mimeType:asset?.mimeType??bound?.mimeType??'application/octet-stream',url:`/api/assets/${encodeURIComponent(id)}/file`,nodeId:bound?.nodeId??asset?.nodeId,itemId:item?.id,role:item?role(item.id):undefined,missing:!asset,
      ...(typeof record?.inputs.prompt==='string'?{nodePrompt:redactDiagnostic(record.inputs.prompt)}:{}),checks:(item?.checks??[]).map(c=>({description:c.description,verdict:c.verdict,findings:c.findings.map(redactDiagnostic)}))};
  });
  const values:ActivityOutput[]=ordered.flatMap(item=>item.outputs.flatMap((output,index)=>{
    if(output.assetId||output.value===undefined)return [];
    const record=[...data.records].reverse().find(n=>n.nodeId===output.nodeId&&runs.some(r=>r.id===n.runId));
    return [{id:`text:${item.id}:${output.nodeId}:${output.output}:${index}`,kind:'text' as const,value:redactActivityContent(typeof output.value==='string'?output.value:JSON.stringify(output.value,null,2)),recordId:record?.id,version:output.version??record?.id??report!.scopeHash,filename:item.description,mimeType:'text/plain',url:'',nodeId:output.nodeId,itemId:item.id,role:role(item.id),missing:false,checks:item.checks.map(c=>({description:redactDiagnostic(c.description),verdict:c.verdict,findings:c.findings.map(redactDiagnostic)}))}];
  }));
  return [...files,...values].sort((a,b)=>(a.role==='final'?0:1)-(b.role==='final'?0:1));
}
export function activitySources(data:ActivityData,runs:Run[],outputs:ActivityOutput[]):ActivitySource[] {
  const outputIds=new Set(outputs.map(o=>o.assetId));
  const originRecords=data.records.filter(n=>assetIds(n.outputs).some(id=>{
    if(!outputIds.has(id))return false;const asset=data.assets.find(a=>a.id===id);if(!asset||asset.nodeId!==n.nodeId)return false;
    const evidence=asset.metadata.executionEvidence as Record<string,unknown>|undefined;
    return (evidence?.nodeRunId??asset.metadata.nodeRunId)===n.id;
  }));
  const records=data.records.filter(n=>runs.some(r=>r.id===n.runId)||originRecords.includes(n));
  const close= data.closures?.[runs.find(r=>r.goalId)?.goalId??'']?.closedAt;
  const readReceipts=data.events.filter(e=>runs.some(r=>r.id===e.runId)&&e.type==='tool.completed').flatMap(e=>e.readAssets??[]);
  const sources:ActivitySource[]=data.assets.filter(a=>(!close||a.createdAt<=close||records.some(n=>assetIds(n.inputs).includes(a.id)))&&(a.kind==='source'||records.some(n=>assetIds(n.inputs).includes(a.id))||readReceipts.some(ref=>ref.assetId===a.id))).map(asset=>{
    const readers=records.filter(n=>assetIds(n.inputs).includes(asset.id));
    const viewed=readReceipts.some(ref=>ref.assetId===asset.id&&(ref.version===undefined||ref.version===(asset.version??asset.createdAt)));
    const role=viewed||readers.some(n=>n.status==='succeeded'&&(n.nodeType.startsWith('document.')||n.nodeType==='llm'))?'read':readers.length?'unknown':'uploaded';
    return {assetId:asset.id,version:asset.version??asset.createdAt,filename:asset.filename,mimeType:asset.mimeType,url:`/api/assets/${encodeURIComponent(asset.id)}/file`,role,outputAssetIds:[],
      evidence:role==='read'?'已有读取记录，后续生成用途需另外核对。':role==='unknown'?'输入绑定已记录，但缺少可确认的实际提交证据。':'已上传；未记录进入本次生成输入的证据。',...(asset.page?{page:asset.page}:{})};
  });
  const relationships:ActivitySource[]=[];
  function link(source:ActivitySource,output:ActivityOutput,record:NodeRun,role:'image_input'|'text_input',evidence:string,attemptId=record.id) {
    if(relationships.some(s=>s.assetId===source.assetId&&s.role===role&&s.outputAssetIds.includes(output.id)&&s.attemptId===attemptId))return;
    relationships.push({...source,id:`${source.assetId}:${output.id}:${role}:${attemptId}`,role,evidence,attemptId,outputAssetIds:[output.id]});
  }
  const object=(v:unknown):Record<string,any>|undefined=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:undefined;
  for(const output of outputs) {
    const asset=data.assets.find(a=>a.id===output.assetId);
    if(!asset) {
      const record=records.find(n=>n.id===output.recordId);if(record)for(const id of promptSourceIds(data,record,new Set())) {const source=sources.find(s=>s.assetId===id);if(source)link(source,output,record,'text_input','执行快照记录了文本处理来源链；不表示逐字采用，也不等同于向生图服务提交原图。');}
      continue;
    }
    const explicit=object(asset.metadata.executionEvidence);
    const originId=explicit?.nodeRunId??asset.metadata.nodeRunId;
    const candidates=records.filter(n=>n.nodeType.startsWith('image.')&&assetIds(n.outputs).includes(asset.id));
    const record=candidates.find(n=>n.id===originId)??candidates[0];if(!record)continue;
    const evidence=explicit?.submission==='sent'&&explicit.nodeRunId===record.id?explicit:
      !explicit&&asset.metadata.generationMode==='reference_generation'&&record.status==='succeeded'?asset.metadata:undefined;
    if(evidence&&Array.isArray(evidence.referenceAssets))for(const ref of evidence.referenceAssets) {
      if(!object(ref))continue;
      const source=sources.find(s=>s.assetId===ref.assetId);const original=data.assets.find(a=>a.id===ref.assetId);
      const stored=object(original?.metadata.storage)?.sha256??original?.metadata.imageSha256;
      if(!source||!original||typeof ref.sha256!=='string'||!/^[a-f0-9]{64}$/.test(ref.sha256)||stored!==ref.sha256||
        (ref.version!=null&&original.version!=null&&ref.version!==original.version))continue;
      link(source,output,record,'image_input',!runs.some(r=>r.id===record.runId)?'该成果原生成请求已保存这些素材的版本与内容标识；本轮复用此版本，不代表再次提交。':explicit?'已保存本次请求提交后的素材版本与内容标识；不代表像素级复制。':'历史生成成功时保存的引用清单与原素材内容标识一致；不代表像素级复制。',typeof explicit?.attemptId==='string'?explicit.attemptId:record.id);
    }
    for(const id of promptSourceIds(data,record,new Set())) {
      const source=sources.find(s=>s.assetId===id);if(!source)continue;
      link(source,output,record,'text_input','执行快照记录了文本处理来源链；不表示逐字采用，也不等同于向生图服务提交原图。');
    }
  }
  return [...relationships,...sources.filter(source=>!relationships.some(s=>s.assetId===source.assetId))];
}
function promptSourceIds(data:ActivityData,record:NodeRun,seen:Set<string>,field='prompt'):string[] {
  if(seen.size>32||seen.has(record.id+':'+field))return [];
  seen.add(record.id+':'+field);
  const graph=data.captured?.get(record.runId);const raw=graph?.nodes.find(n=>n.id===record.nodeId)?.data.inputsValues?.[field];
  const selectors=raw?.type==='ref'?[raw.content]:raw?.type==='template'?[...raw.content.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map(m=>m[1].split('.')):[];
  return selectors.flatMap(selector=>{
    const source=data.records.find(n=>n.runId===record.runId&&n.nodeId===selector[0]&&n.outputs);if(!source)return [];
    let value:unknown=source.outputs;for(const key of selector.slice(1))value=value&&typeof value==='object'?(value as Record<string,unknown>)[key]:undefined;
    if(value===undefined||(raw?.type==='template'?!(typeof value==='string'&&value.length&&typeof record.inputs[field]==='string'&&record.inputs[field].includes(value)):!isDeepStrictEqual(value,record.inputs[field])))return [];
    return [...assetIds(source.inputs),...Object.keys(source.inputs).flatMap(name=>promptSourceIds(data,source,seen,name))];
  });
}
function activityStatus(goal:Goal|undefined,runs:Run[],report:DeliveryReport|undefined,outcomes:ReturnType<typeof eventIssues>,requiresDelivery:boolean):ActivityStatus {
  if(goal?.status==='stopped')return 'interrupted';
  if(outcomes.unresolvedSubmission)return 'needs_verification';
  const active=runs.filter(r=>['queued','running'].includes(r.status));
  if(active.length)return report?.status==='reviewing'?'reviewing':active.every(r=>r.status==='queued')?'queued':'running';
  if(goal?.status==='waiting_user'||goal?.questions?.some(q=>q.status==='open'))return 'needs_input';
  if(outcomes.executionFailed)return 'failed';
  if(report?.status==='needs_adjustment')return 'needs_adjustment';
  if(report?.status==='not_checked'||report?.status==='reviewing'||report?.status==='waiting_run')return 'not_checked';
  if(report?.status==='ready')return goal?.status==='completed'?'succeeded':'ready';
  if(goal?.status==='completed'&&!requiresDelivery&&successfulFinalReply(goal,runs))return 'succeeded';
  if(outcomes.failed)return 'failed';
  if(!goal)return runs.some(r=>r.status==='interrupted')?'interrupted':'succeeded';
  return 'needs_plan';
}

function frozenDelivery(closure:ActivityClosure) {
  const report=closure.delivery;
  if(!report)return;
  const invalid=new Map<string,string>();
  for(const item of closure.goal.acceptance?.items??[]) {
    const issue=referenceCoverageDeclarationIssue(item);
    if(issue)invalid.set(item.id,issue);
  }
  if(!invalid.size)return report;
  const code='REFERENCE_COVERAGE_SOURCES_REQUIRED';
  const issues=[...report.issues];
  for(const [itemId,message] of invalid)if(!issues.some(issue=>issue.code===code&&issue.itemId===itemId))
    issues.push({code,itemId,message});
  const items=report.items.map(item=>{
    const issue=invalid.get(item.id);
    if(!issue)return item;
    return {...item,status:'needs_plan' as const,findings:[...new Set([...item.findings,issue])],checks:item.checks.map(check=>{
      if(check.kind!=='structural'||check.rule!=='reference_coverage')return check;
      return {...check,verdict:item.outputs.length?'failed' as const:'not_checked' as const,findings:[...new Set([...check.findings,issue])]};
    })};
  });
  return {...report,issues,items,status:'needs_plan' as const};
}

function reportSignature(goal:Goal, detail:ActivityDetail, graph:Workflow, report?:DeliveryReport):string {
  const nodes=new Set([...detail.stages.flatMap(stage=>[...stage.nodeIds,...stage.attempts.map(attempt=>attempt.nodeId)]),
    ...(goal.acceptance?.bindings.map(binding=>binding.nodeId)??[]),...detail.outputs.flatMap(output=>output.nodeId?[output.nodeId]:[])]);
  const workflow=[...nodes].sort().map(id=>semanticAncestors(graph,id));
  const significantRuns=detail.runs.filter(run=>!['chat','resume'].includes(run.operation)||['failed','interrupted','unknown'].includes(run.status));
  const outputFacts=detail.outputs.map(({id,nodeId,kind,version,value,missing})=>({id,nodeId,version:kind==='file'?version:undefined,value,missing}));
  const issueFacts=detail.issues.map(({createdAt:_createdAt,...issue})=>issue);
  const questionFacts=detail.openQuestions.map(({id,text,options,nodeIds})=>({id,text,options,nodeIds}));
  // Ordinary coordinator completion and freezing a ready report preserve the evidence summarized in that turn.
  const outcome=['waiting_user','stopped','failed'].includes(goal.status)?goal.status:undefined;
  const facts={goalId:goal.id,requirement:goal.requirement,requirements:report?.requirements??detail.requirements,acceptance:goal.acceptance,
    constraints:goal.constraints,outcome,workflow,currentInputsChanged:detail.currentInputsChanged,
    runs:significantRuns.map(({id,nodeId,operation,status})=>({id,nodeId,operation,status})),
    outputs:outputFacts,issues:issueFacts,questions:questionFacts,unresolvedSubmission:detail.unresolvedSubmission,
    delivery:detail.delivery&&report?{status:report.status,items:report.items,issues:report.issues,observations:report.session?.observations}:undefined};
  return createHash('sha256').update(canonical(facts)).digest('hex');
}

export function projectActivity(data:ActivityData,goal?:Goal,legacyRun?:Run):ActivityDetail {
  const closure=goal?data.closures?.[goal.id]:undefined;
  goal=closure?.goal??goal;
  if(goal)goal=closure?.projectedPlan?{...goal,plan:closure.projectedPlan}:projectGoal(goal,{...data.task,graph:closure?.graph??data.task.graph},
    data.runs,data.captured??new Map(),closure?data.records.map(({stale,...record})=>record):data.records);
  const runs=data.runs.filter(r=>associated(data,r,goal,legacyRun)&&beforeClosure(r.createdAt,closure));
  const report=(closure&&frozenDelivery(closure))??(goal?data.reports[goal.id]:undefined);
  const outcomes=eventIssues(data,runs,goal,closure);
  const {issues,unresolvedSubmission}=outcomes;
  const requiresDelivery=!!goal&&(!!goal.acceptance||report?.acceptanceRevision!=null||goalImageWorkRequired(data.task,goal,data.goals,data.runs,data.captured??new Map(),data.workspaceEvents)||data.records.some(n=>runs.some(r=>r.id===n.runId)&&n.nodeType.startsWith('image.')));
  for(const issue of requiresDelivery?report?.issues??[]:[]) {
    if(issue.code==='EXECUTION_PENDING'||issue.code==='EXECUTION_UNKNOWN'&&unresolvedSubmission)continue;
    issues.push({id:`delivery:${issue.code}:${issue.itemId??''}:${issue.batchId??''}`,code:issue.code,message:redactDiagnostic(issue.message),state:'open',submission:'unknown',phase:'review',needsUserAction:false,createdAt:goal?.updatedAt??legacyRun!.updatedAt});
  }
  const outputs=outputsFor(data,runs,report,goal);
  const currentCount=report?.items.length?new Set(report.items.flatMap(i=>i.outputs.map((o,index)=>o.assetId??`text:${i.id}:${o.nodeId}:${o.output}:${index}`))).size:outputs.length;
  const pendingFor=(g:Goal)=>data.runs.some(r=>associated(data,r,g)&&['queued','running','unknown'].includes(r.status));
  const ended=!!goal&&(goal.status==='stopped'||goal.status==='completed'&&!unresolvedSubmission&&!pendingFor(goal)&&(!!closure||(requiresDelivery?report?.status==='ready':successfulFinalReply(goal,runs))));
  const other=data.goals.find(g=>g.id===data.currentGoalId&&g.id!==goal?.id&&g.status!=='stopped'&&(g.status!=='completed'||pendingFor(g)));
  const requirement=goal?.requirement??legacyRun?.message??'历史执行记录';
  const status=activityStatus(goal,runs,report,outcomes,requiresDelivery);
  const canContinue=!!goal&&ended&&!other;
  const currentInputsChanged=!!closure&&[...new Set(outputs.flatMap(o=>o.nodeId?[o.nodeId]:[]).concat(goal?.acceptance?.bindings.map(b=>b.nodeId)??[]))].some(id=>nodeResultIsStale(closure.graph,data.task.graph,id));
  const reviewReport=goal?data.reports[goal.id]??report:report;
  const identities=(r:DeliveryReport|undefined)=>JSON.stringify(r?.items.flatMap(i=>i.outputs.filter(o=>o.assetId).map(o=>[o.assetId,o.version])).sort());
  const reviewAvailable=!!goal&&!!reviewReport?.batches.length&&!other&&!unresolvedSubmission&&!pendingFor(goal)&&!goal.questions?.some(q=>q.status==='open')&&!currentInputsChanged&&identities(reviewReport)===identities(report)&&!['waiting_run','needs_plan'].includes(reviewReport.status);
  const taskRuns=runs.map(r=>({id:r.id,taskId:r.taskId,goalId:r.goalId,operation:r.operation,status:r.status,inputRevision:r.inputRevision,createdAt:r.createdAt,updatedAt:r.updatedAt,parentRunId:r.parentRunId,nodeId:r.nodeId,...(r.error?{error:redactDiagnostic(r.error)}:{})}));
  const stages=(goal?.plan??[]).filter((p):p is Record<string,unknown>=>!!p&&typeof p==='object').map((p,i):ActivityStage=>{
    const runIds=Array.isArray(p.runIds)?p.runIds.filter((id):id is string=>typeof id==='string'&&runs.some(r=>r.id===id)):[];
    const nodeIds=Array.isArray(p.nodeIds)?p.nodeIds.filter((id):id is string=>typeof id==='string'):[];
    return {id:String(p.id??i),title:String(p.title??'处理阶段'),titleSource:p.titleSource==='system'||p.title==null?'system':'plan',status:runIds.length?String(p.status??'not_recorded'):'not_recorded',...(typeof p.reason==='string'?{reason:redactDiagnostic(p.reason)}:{}),runIds,nodeIds,attempts:stageAttempts(data,runIds,nodeIds)};
  });
  if(!stages.length)for(const run of runs)stages.push({id:run.id,title:({chat:'理解与沟通',execute:'执行画布',resume:'检查与跟进',delegate:'子任务',extract:'读取素材',generate:'制作图像',export:'导出成果'} as const)[run.operation],titleSource:'system',status:run.status,runIds:[run.id],nodeIds:run.nodeId?[run.nodeId]:[],attempts:stageAttempts(data,[run.id],run.nodeId?[run.nodeId]:[])});
  const detail:ActivityDetail={id:goal?'goal:'+goal.id:'legacy:'+legacyRun!.id,goalId:goal?.id,title:requirement.slice(0,60),requirement,status,legacy:!goal,createdAt:goal?.createdAt??legacyRun!.createdAt,updatedAt:runs.map(r=>r.updatedAt).concat(goal?.updatedAt??[]).sort().at(-1)??legacyRun!.updatedAt,
    outputCount:currentCount,pendingIssueCount:issues.filter(i=>i.needsUserAction).length+(goal?.questions?.filter(q=>q.status==='open').length??0),resolvedIssueCount:issues.filter(i=>i.state==='resolved').length,unresolvedSubmission,
    canStop:!!goal&&goal.id===data.currentGoalId&&!ended,canContinue,continueBlockedReason:other?'当前项目还有未结束的任务，请先查看当前任务。':!canContinue?'任务尚未结束，补充指令会继续当前任务。':undefined,continuedFromGoalId:goal?.continuedFromGoalId,blockingActivityId:other?'goal:'+other.id:undefined,
    requirements:report?.requirements.map(r=>({messageId:r.messageId,text:r.text}))??data.task.messages.filter(m=>m.role==='user'&&runs.some(r=>r.id===m.runId)).map(m=>({messageId:m.id,text:m.text})),
    runs:taskRuns,stages,outputs,sources:activitySources(data,runs,outputs),issues,openQuestions:goal?.questions?.filter(q=>q.status==='open')??[],delivery:requiresDelivery&&report?safeDelivery(report):undefined,
    review:goal&&reviewReport?{available:reviewAvailable,scopeHash:reviewReport.scopeHash,blockedReason:reviewAvailable?undefined:other?'请先查看当前未结束任务。':currentInputsChanged||identities(reviewReport)!==identities(report)?'当前输入或成果版本已变化，不能按旧版本范围直接复查。':'当前没有可检查的图片范围，或仍有问题/执行结果需要核实。',outputs:outputs.filter((o):o is ActivityOutput&{assetId:string}=>!!o.assetId&&o.mimeType.startsWith('image/')&&reviewReport.items.some(i=>i.outputs.some(item=>item.assetId===o.assetId))).map(o=>({assetId:o.assetId,version:o.version,filename:o.filename}))}:undefined,
    historyFrozen:!!closure,currentInputsChanged,notices:[...(!closure&&goal&&goal.id!==data.currentGoalId?['该历史任务尚无冻结的交付记录，检查结果按现有证据显示。']:[]),...(eventsMissing(data,runs)?['部分历史工具记录未保存具体原因。']:[])]};
  if(goal)detail.reportSignature=reportSignature(goal,detail,closure?.graph??data.task.graph,report);
  return detail;
}
function eventsMissing(data:ActivityData,runs:Run[]) {return data.events.some(e=>e.type==='tool.failed'&&!e.problem&&runs.some(r=>r.id===e.runId));}
function stageAttempts(data:ActivityData,runIds:string[],nodeIds:string[]) {
  return data.records.filter(n=>runIds.includes(n.runId)&&(!nodeIds.length||nodeIds.includes(n.nodeId))).map(n=>({id:n.id,runId:n.runId,nodeId:n.nodeId,nodeType:n.nodeType,status:n.status,startedAt:n.startedAt,
    inputs:redactDiagnostic(JSON.stringify(n.inputs,null,2)),config:redactDiagnostic(JSON.stringify(n.config??{},null,2)),outputs:redactDiagnostic(JSON.stringify(n.outputs??{},null,2))}));
}
function safeDelivery(report:DeliveryReport) {
  return {goalId:report.goalId,status:report.status,scopeHash:report.scopeHash,issues:report.issues.map(i=>({code:i.code,message:redactDiagnostic(i.message),...(i.itemId?{itemId:i.itemId}:{}),...(i.batchId?{batchId:i.batchId}:{})})),items:report.items.map(i=>({
    id:i.id,description:redactDiagnostic(i.description),status:i.status,findings:i.findings.map(redactDiagnostic),checks:i.checks.map(c=>({...c,description:redactDiagnostic(c.description),findings:c.findings.map(redactDiagnostic)})),
    outputs:i.outputs.map(o=>({...o,...(o.value!==undefined?{value:redactActivityContent(typeof o.value==='string'?o.value:JSON.stringify(o.value))}:{})}))}))};
}
