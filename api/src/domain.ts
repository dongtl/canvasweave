import { randomUUID } from 'node:crypto';
import type { Asset, ConversationEvent, DeliveryScopeChangedDetails, GraphOperation, InputValue, Message, NodeRun, ResultRef, Task, Workflow, WorkflowNode } from './contracts.js';
import {redactDiagnostic} from './activity-redaction.js';
import {canvasNodeSize, findNodePosition, layoutSources} from './canvas-layout.js';
import {isExecutionFailure} from './execution-failure.js';
import {graphEditTools,graphEditPreflightCodes} from './graph-edit-evidence.js';

export type FieldValidationDetails = {fieldErrors: {path:string; code:string; message:string}[]};

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string,
    public details?:DeliveryScopeChangedDetails|FieldValidationDetails) { super(message); }
}
export const now = () => new Date().toISOString();
export const uuid = () => randomUUID();
// The executor interpolates dotted node.output paths. Single-name placeholders stay literal.
export const templateReferencePattern = /\{\{\s*([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}\}/g;
export function templateSelectors(text:string):string[][] {
  return [...text.matchAll(templateReferencePattern)].map(([,source,path])=>[source,...path.split('.')]);
}
export const fail = (code: string, message: string, status = 400): never => { throw new ApiError(status, code, message); };
export const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// 正文不按统一字符数裁剪或拒绝；只有 ID、标题等结构字段才显式传入长度约束。
// HTTP 请求大小由传输层控制，模型上下文容量由对应模型的 Agent 配置处理。
export const nonempty = (v: unknown, max?: number): v is string => typeof v === 'string' && v.trim().length > 0 && (max === undefined || v.length <= max);

const reservedKeys = new Set(['__proto__','prototype','constructor']);

function validateInputValue(value: unknown, checkReference: (selector: string[]) => void, member = false): asserts value is InputValue {
  if (!object(value) || !Object.hasOwn(value, 'content')) return fail('INVALID_INPUT', 'Input binding is invalid');
  if ((member || value.type === 'collection') && Object.keys(value).some(key => key !== 'type' && key !== 'content'))
    fail('INVALID_INPUT', 'Collection bindings and members accept only type and content');
  if (member && value.type !== 'constant' && value.type !== 'ref') fail('INVALID_INPUT', 'Collection members must be constant or ref');
  switch (value.type) {
    case 'constant': return;
    case 'ref': {
      const selector = value.content;
      if (!Array.isArray(selector) || selector.length < 2 ||
        !selector.every(part => nonempty(part, 128) && !reservedKeys.has(part)) ||
        /[.\s]/.test(selector[1])) return fail('INVALID_INPUT', 'Input reference selector is invalid');
      checkReference(selector);
      return;
    }
    case 'template': {
      if (typeof value.content !== 'string') return fail('INVALID_INPUT', 'Template must be text');
      const remaining = value.content.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, expression: string) => {
        if(/^[A-Za-z0-9_-]+$/.test(expression.trim()))return '';
        validateInputValue({type:'ref',content:expression.trim().split('.')}, checkReference);
        return '';
      });
      if (remaining.includes('{{') || remaining.includes('}}')) fail('INVALID_INPUT', 'Template reference is malformed');
      return;
    }
    case 'collection':
      if (!Array.isArray(value.content)) return fail('INVALID_INPUT', 'Collection content must be an array');
      for (const item of value.content) validateInputValue(item, checkReference, true);
      return;
    default: fail('INVALID_INPUT', 'Unknown input binding type');
  }
}

function upstreamAncestors(nodeId: string, parents: (nodeId: string) => string[]): Set<string> {
  const found = new Set<string>();
  const pending = [nodeId];
  while (pending.length) {
    for (const parent of parents(pending.pop()!)) {
      if (!found.has(parent)) {
        found.add(parent);
        pending.push(parent);
      }
    }
  }
  return found;
}

function validPosition(position: unknown): position is WorkflowNode['position'] {
  return object(position) && Number.isFinite(position.x) && Number.isFinite(position.y);
}

function validNode(node: unknown): node is WorkflowNode {
  return object(node) && nonempty(node.id, 128) &&
    nonempty(node.type, 128) && /^[A-Za-z][A-Za-z0-9._:-]*$/.test(node.type) &&
    (node.definitionVersion === undefined || (Number.isSafeInteger(node.definitionVersion) && Number(node.definitionVersion) > 0)) &&
    validPosition(node.position) &&
    object(node.data) && nonempty(node.data.label, 300) &&
    (node.data.config === undefined || object(node.data.config)) &&
    (node.data.inputsValues === undefined || object(node.data.inputsValues));
}
export function validateGraph(graph: Workflow) {
  if (!object(graph) || (graph.schemaVersion !== undefined && graph.schemaVersion !== 1 && graph.schemaVersion !== 2)) fail('INVALID_GRAPH', 'Unsupported graph schema version');
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > 500 || graph.edges.length > 2000) fail('INVALID_GRAPH', 'Graph size is invalid');
  const ids = new Set<string>();
  const conditions = new Set<string>();
  for (const n of graph.nodes) {
    if (!validNode(n) || ids.has(n.id)) fail('INVALID_GRAPH', 'Node is invalid or duplicated');
    ids.add(n.id);
    if (n.type === 'condition') conditions.add(n.id);
  }
  const connections = new Set<string>();
  const edgeIds = new Set<string>();
  const adjacency = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!object(edge) || !ids.has(edge.sourceNodeID) || !ids.has(edge.targetNodeID) || edge.sourceNodeID === edge.targetNodeID) fail('INVALID_GRAPH', 'Edge references an invalid node');
    for (const port of [edge.sourcePortID, edge.targetPortID]) if (port !== undefined && !nonempty(port, 128)) fail('INVALID_GRAPH', 'Edge port is invalid');
    if (graph.schemaVersion === 2 && conditions.has(edge.sourceNodeID) && edge.sourcePortID !== 'true' && edge.sourcePortID !== 'false')
      fail('INVALID_INPUT', 'Condition source port must be true or false');
    if (edge.id !== undefined) {
      if (!nonempty(edge.id, 128) || edgeIds.has(edge.id)) fail('INVALID_GRAPH', 'Edge ID is invalid or duplicated');
      edgeIds.add(edge.id);
    }
    const key = JSON.stringify([edge.sourceNodeID, edge.sourcePortID ?? '', edge.targetNodeID, edge.targetPortID ?? '']);
    if (connections.has(key)) fail('INVALID_GRAPH', 'Duplicate edge');
    connections.add(key);
    adjacency.set(edge.sourceNodeID, [...(adjacency.get(edge.sourceNodeID) ?? []), edge.targetNodeID]);
    parents.set(edge.targetNodeID, [...(parents.get(edge.targetNodeID) ?? []), edge.sourceNodeID]);
  }
  const active = new Set<string>(), visited = new Set<string>();
  const visit = (id: string) => {
    if (active.has(id)) fail('INVALID_GRAPH', 'Graph contains a cycle');
    if (visited.has(id)) return;
    active.add(id);
    for (const next of adjacency.get(id) ?? []) visit(next);
    active.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
  if (graph.schemaVersion === 2) {
    for (const node of graph.nodes) {
      const ancestors = upstreamAncestors(node.id, id => parents.get(id) ?? []);
      const checkReference = (selector: string[]) => {
        if (!ancestors.has(selector[0])) fail('INVALID_INPUT', 'Input reference must name an upstream ancestor');
      };
      for (const value of Object.values(node.data.inputsValues ?? {})) validateInputValue(value, checkReference);
    }
  }
}
export function validateMaterialRefs(graph: Workflow, assets: Asset[]) {
  const ids = new Set(assets.map(a => a.id));
  for (const node of graph.nodes) {
    for (const key of ['assetId', 'baseAssetId']) {
      const value = node.data[key];
      if (value != null && (!nonempty(value, 128) || !ids.has(value))) fail('INVALID_ASSET', 'Node material does not belong to this task');
    }
    for (const key of ['sourceIds', 'extractedIds']) {
      const values = node.data[key];
      if (values != null && (!Array.isArray(values) || !values.every(v => typeof v === 'string' && ids.has(v)))) fail('INVALID_ASSET', 'Node materials do not belong to this task');
    }
    if (graph.schemaVersion === 2) {
      for (const input of Object.values(node.data.inputsValues ?? {})) {
        for (const member of input.type === 'collection' ? input.content : [input]) {
          if (member.type === 'constant') validateAssetValues(member.content, assets);
        }
      }
    }
  }
}

/** Asset IDs remain task-scoped even when nested in generic constant inputs. */
export function validateAssetValues(value: unknown, assets: Asset[], depth = 0): void {
  if (depth > 40) fail('INVALID_ASSET', 'Material value nesting is too deep');
  if (Array.isArray(value)) { for (const item of value) validateAssetValues(item, assets, depth + 1); return; }
  if (!object(value)) return;
  if (Object.hasOwn(value, 'assetId')) {
    const asset = assets.find(item => item.id === value.assetId);
    if (!nonempty(value.assetId, 128) || !asset) fail('INVALID_ASSET', 'Material reference does not match a task asset');
    if (value.version !== undefined) {
      if (asset!.version === undefined) fail('ASSET_REFERENCE_VERSION_UNDECLARED', '素材没有声明版本号，请重新读取当前素材引用，不要自行填写版本号。');
      if (!Number.isSafeInteger(value.version) || Number(value.version) < 1 || value.version !== asset!.version)
        fail('ASSET_REFERENCE_VERSION_MISMATCH', '素材引用的版本号与实际声明版本不一致，请重新选择或读取准确版本后重试。');
    }
    if (value.mimeType !== undefined && value.mimeType !== asset!.mimeType)
      fail('ASSET_REFERENCE_MIME_MISMATCH', '素材引用的文件类型与实际类型不一致，请重新选择正确素材。');
  }
  for (const item of Object.values(value)) validateAssetValues(item, assets, depth + 1);
}

export function validateNodeRun(raw: unknown): NodeRun {
  if (!object(raw) || !['id','runId','taskId','nodeId','nodeType'].every(key => nonempty(raw[key], 128)) ||
    !Number.isSafeInteger(raw.definitionVersion) || Number(raw.definitionVersion) < 1 ||
    !['running','succeeded','failed','skipped','unknown'].includes(String(raw.status)) || !object(raw.inputs) ||
    (raw.imageInputs!==undefined&&(!object(raw.imageInputs)||Object.values(raw.imageInputs).some(ref=>!object(ref)||!nonempty(ref.assetId,128)))) ||
    (raw.outputs !== undefined && !object(raw.outputs)) || (raw.config !== undefined && !object(raw.config)) || !nonempty(raw.startedAt, 80) || !Number.isFinite(Date.parse(raw.startedAt)) ||
    (raw.finishedAt !== undefined && (!nonempty(raw.finishedAt, 80) || !Number.isFinite(Date.parse(raw.finishedAt)))) ||
    (raw.inputHash !== undefined && !nonempty(raw.inputHash, 256)) ||
    (raw.error !== undefined && (typeof raw.error !== 'string' || raw.error.length > 10000)) ||
    (raw.failure!==undefined&&(!isExecutionFailure(raw.failure)||(raw.failure.nodeId!==undefined&&raw.failure.nodeId!==raw.nodeId)))) fail('INVALID_NODE_RUN', 'Node execution record is invalid');
  return raw as unknown as NodeRun;
}
export function applyOperations(task: Task, operations: unknown): Task {
  if (!Array.isArray(operations) || operations.length > 100) fail('INVALID_OPERATIONS', 'Operations must be an array of at most 100');
  const graph: Workflow = structuredClone(task.graph);
  const collectionBindings: Array<{node:WorkflowNode; inputName:string; value:InputValue; sources:string[]}> = [];
  const ancestorsOf = (nodeId: string) => upstreamAncestors(nodeId,
    id => graph.edges.filter(edge => edge.targetNodeID === id).map(edge => edge.sourceNodeID));
  for (const op of operations as GraphOperation[]) {
    if (!object(op)) fail('INVALID_OPERATIONS', 'Operation is invalid');
    switch (op.type) {
      case 'bind_input': {
        if (graph.schemaVersion !== 2) fail('INVALID_INPUT', 'Input binding requires a version 2 workflow');
        const node = graph.nodes.find(n => n.id === op.id);
        if (!node) fail('NODE_NOT_FOUND', 'Node does not exist', 404);
        if (!nonempty(op.inputName, 128) || reservedKeys.has(op.inputName)) fail('INVALID_INPUT', 'Input name is invalid');
        const sources = new Set<string>();
        validateInputValue(op.value, selector => sources.add(selector[0]));
        if (op.sourcePortID !== undefined && !nonempty(op.sourcePortID,128)) fail('INVALID_INPUT','Source port is invalid');
        if (op.value.type === 'ref') {
          const sourceId = op.value.content[0];
          const source=graph.nodes.find(n=>n.id===sourceId);
          if (!source || source.id===op.id) fail('INVALID_INPUT','Input source must be another workflow node');
          if (source!.type==='condition' && op.sourcePortID!==undefined && !['true','false'].includes(op.sourcePortID)) fail('INVALID_INPUT','Condition source port must be true or false');
          const needsEdge=op.sourcePortID!==undefined
            ? !graph.edges.some(e=>e.sourceNodeID===source!.id && e.targetNodeID===op.id && e.sourcePortID===op.sourcePortID)
            : !ancestorsOf(op.id).has(source!.id);
          if(needsEdge) {
            if(source!.type==='condition' && op.sourcePortID===undefined) fail('INVALID_INPUT','A new condition dependency requires an explicit sourcePortID');
            graph.edges.push({sourceNodeID:source!.id,targetNodeID:op.id,...(op.sourcePortID?{sourcePortID:op.sourcePortID}:{})});
          }
        }
        const value = structuredClone(op.value);
        if (value.type === 'collection') {
          if (op.sourcePortID !== undefined) fail('INVALID_INPUT','Collection condition sources require explicit branch edges in the same batch');
          for (const source of sources) {
            if (source === op.id || !graph.nodes.some(n => n.id === source)) fail('INVALID_INPUT','Input source must be another workflow node');
          }
          collectionBindings.push({node:node!,inputName:op.inputName,value,sources:[...sources]});
        }
        node!.data.inputsValues={...(node!.data.inputsValues??{}),[op.inputName]:value};
        break;
      }
      case 'add_node': {
        if (!validNode(op.node)) fail('INVALID_GRAPH', 'Node is invalid');
        const node = structuredClone(op.node);
        node.position = findNodePosition(graph, {position: node.position, sourceIds: layoutSources(node), size: canvasNodeSize(node)});
        if (graph.schemaVersion === 2) node.definitionVersion ??= 1;
        graph.nodes.push(node);
        break;
      }
      case 'set_positions': {
        if (!Array.isArray(op.positions) || op.positions.length > 500)
          fail('INVALID_LAYOUT', '画布位置无效');
        const changes = new Map<string, typeof op.positions[number]>();
        for (const change of op.positions) {
          if (!object(change) || !nonempty(change.id, 128) || changes.has(change.id) ||
              !validPosition(change.expectedPosition) || !validPosition(change.position))
            fail('INVALID_LAYOUT', '画布位置无效');
          changes.set(change.id, change);
        }
        if (graph.nodes.length !== changes.size || graph.nodes.some(node => {
          const before = changes.get(node.id)?.expectedPosition;
          return !before || before.x !== node.position.x || before.y !== node.position.y;
        })) fail('LAYOUT_CONFLICT', '画布中的节点或位置已变化，请刷新后重新整理', 409);
        for (const node of graph.nodes) node.position = changes.get(node.id)!.position;
        break;
      }
      case 'update_node': {
        const node = graph.nodes.find(n => n.id === op.id);
        if (!node) throw new ApiError(404, 'NODE_NOT_FOUND', 'Node does not exist');
        if (op.unsetData !== undefined) {
          if (!Array.isArray(op.unsetData) || !op.unsetData.every(key => nonempty(key, 128))) fail('INVALID_GRAPH', 'Unset data keys are invalid');
          for (const key of op.unsetData) delete node.data[key];
        }
        if (op.data !== undefined) {
          if (!object(op.data)) fail('INVALID_GRAPH', 'Node data is invalid');
          node.data = { ...node.data, ...op.data };
        }
        if (op.position !== undefined) node.position = op.position;
        break;
      }
      case 'remove_node': {
        const index = graph.nodes.findIndex(n => n.id === op.id);
        if (index < 0) fail('NODE_NOT_FOUND', 'Node does not exist', 404);
        graph.nodes.splice(index, 1);
        graph.edges = graph.edges.filter(e => e.sourceNodeID !== op.id && e.targetNodeID !== op.id);
        break;
      }
      case 'set_edges':
        if (!Array.isArray(op.edges) || !op.edges.every(object)) fail('INVALID_GRAPH', 'Edges are invalid');
        graph.edges = structuredClone(op.edges);
        break;
      default: fail('INVALID_OPERATIONS', 'Unknown operation');
    }
  }
  // Check collections against the final explicit edges, even when set_edges follows bind_input.
  const parents = new Map<string, string[]>();
  const addParent = (source: string, target: string) => {
    const existing = parents.get(target);
    if (existing) existing.push(source);
    else parents.set(target, [source]);
  };
  for (const edge of graph.edges) addParent(edge.sourceNodeID, edge.targetNodeID);
  const collectionAncestors = (target: string) => upstreamAncestors(target, id => parents.get(id) ?? []);
  const conditionalSources: Array<{source: string; target: string}> = [];
  for (const {node,inputName,value,sources} of collectionBindings) {
    if (!graph.nodes.includes(node) || node.data.inputsValues?.[inputName] !== value) continue;
    let ancestors = collectionAncestors(node.id);
    for (const source of sources) {
      const sourceNode = graph.nodes.find(n => n.id === source);
      if (!sourceNode) fail('INVALID_INPUT','Input source must be another workflow node');
      if (ancestors.has(source)) continue;
      if (sourceNode!.type === 'condition') {
        conditionalSources.push({source,target:node.id});
      } else {
        graph.edges.push({sourceNodeID:source,targetNodeID:node.id});
        addParent(source,node.id);
        ancestors = collectionAncestors(node.id);
      }
    }
  }
  for (const {source,target} of conditionalSources) {
    if (!collectionAncestors(target).has(source))
      fail('INVALID_INPUT','Collection condition sources require explicit branch edges in the same batch');
  }
  validateGraph(graph);
  return { ...task, graph, revision: task.revision + 1, updatedAt: now() };
}
export function validateRefs(refs: unknown, task: Task, assets: Asset[]): ResultRef[] {
  if (!Array.isArray(refs)) fail('INVALID_REFS', 'References must be an array');
  for (const ref of refs as unknown[]) {
    if (!object(ref) || !nonempty(ref.assetId, 128) || !nonempty(ref.nodeId, 128) || !Number.isInteger(ref.version) ||
      !assets.some(a => a.id === ref.assetId && a.taskId === task.id && a.nodeId === ref.nodeId && a.version === ref.version)) fail('INVALID_REFS', 'Reference does not match a task asset');
  }
  return refs as ResultRef[];
}
export function makeMessage(role: Message['role'], text: string, refs: ResultRef[] = [], runId?: string): Message {
  return { id: uuid(), role, text, refs, createdAt: now(), ...(runId?{runId}:{}) };
}

export type ConversationEventInput = Pick<ConversationEvent,'id'|'type'|'text'|'toolName'|'toolCallId'|'relatedRunId'|'commandId'|'nodeIds'|'problem'|'resolvesToolCallIds'|'resolvesToolCalls'|'resolutionScope'|'readAssets'|'modelObservation'|'summaryEvidence'>;
export type SummaryEvidence=NonNullable<ConversationEvent['summaryEvidence']>;
export function validateSummaryEvidence(evidence:unknown):SummaryEvidence {
  if(!object(evidence)||!nonempty(evidence.goalId,128)||typeof evidence.signature!=='string'||!/^[a-f0-9]{64}$/.test(evidence.signature))
    throw new ApiError(400,'INVALID_SUMMARY_EVIDENCE','任务总结依据无效');
  return {goalId:evidence.goalId,signature:evidence.signature};
}
function validateModelObservation(raw:unknown):NonNullable<ConversationEvent['modelObservation']>{
  const hex=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
  if(!object(raw)||Object.keys(raw).some(k=>!['id','snapshotId','profileId','requestedProvider','requestedModel','evidenceBoundary','images','status','submission','observation','providerRequestId'].includes(k))||
    !nonempty(raw.id,128)||!nonempty(raw.snapshotId,128)||!nonempty(raw.profileId,128)||!nonempty(raw.requestedModel,200)||
    (raw.requestedProvider!==undefined&&!nonempty(raw.requestedProvider,100))||!['provider_request','gateway_request'].includes(String(raw.evidenceBoundary))||
    !['submitted','observed','not_checked'].includes(String(raw.status))||!['not_sent','sent','unknown'].includes(String(raw.submission))||
    (raw.observation!==undefined&&(!nonempty(raw.observation,100000)))||(raw.status==='observed'&&!nonempty(raw.observation,100000))||
    (raw.providerRequestId!==undefined&&!nonempty(raw.providerRequestId,200))||!Array.isArray(raw.images)||raw.images.length<1||raw.images.length>20)
    fail('INVALID_MODEL_OBSERVATION','视觉观察回执格式无效');
  for(const image of (raw as Record<string,unknown>).images as unknown[]){
    if(!object(image)||Object.keys(image).some(k=>!['assetId','version','sourceHash','pixelsSha256','crop','documentImageIndex'].includes(k))||!hex(image.pixelsSha256)||
      (image.assetId!==undefined&&!nonempty(image.assetId,128))||(image.sourceHash!==undefined&&!hex(image.sourceHash))||
      (image.version!==undefined&&!(nonempty(image.version,128)||Number.isSafeInteger(image.version)&&Number(image.version)>0))||
      (image.crop!==undefined&&(!Array.isArray(image.crop)||image.crop.length!==4||image.crop.some(x=>typeof x!=='number'||!Number.isFinite(x))))||
      (image.documentImageIndex!==undefined&&(!Number.isSafeInteger(image.documentImageIndex)||Number(image.documentImageIndex)<0)))
      fail('INVALID_MODEL_OBSERVATION','视觉观察图片身份无效');
  }
  return structuredClone(raw) as unknown as NonNullable<ConversationEvent['modelObservation']>;
}
const executePreflight=new Set(['ACCEPTANCE_REQUIRED','ACCEPTANCE_BINDING_REQUIRED','INVALID_ACCEPTANCE_BINDING','ACCEPTANCE_REVISION_CONFLICT',
  'REVISION_CONFLICT','DELIVERY_REQUIREMENTS_CHANGED','DELIVERY_NOT_READY','GOAL_STOPPED','RUN_CANCELLED','DOCUMENT_TEXT_AS_IMAGE_PROMPT',
  'PRESERVE_WITHOUT_REFERENCE','WORKFLOW_NOT_EXECUTABLE','NODE_NOT_FOUND','TOOL_CALL_ID_MISSING','INPUT_VALIDATION_FAILED',
  'EXECUTION_DEPENDENCY_UNAVAILABLE','EXECUTION_PRECHECK_FAILED','PLAN_STEP_NOT_FOUND','INVALID_RUN','RUN_NOT_FOUND','RUN_FINISHED',
  'REVIEW_ONLY','GOAL_AUTHORITY_REQUIRED','INVALID_GRAPH','INVALID_INPUT','MODEL_SNAPSHOT_REQUIRED','TASK_NOT_FOUND','INVALID_REVISION']);
const completionPreflight=new Set(['DELIVERY_SCOPE_CHANGED','DELIVERY_NOT_READY','GOAL_NOT_READY','GOAL_STOPPED','RUN_CANCELLED',
  'RUN_FINISHED','GOAL_AUTHORITY_REQUIRED','DELIVERY_REVIEW_ONLY','GOAL_REQUIREMENT_IMMUTABLE','INVALID_GOAL','INVALID_PLAN',
  'INVALID_ACCEPTANCE','ACCEPTANCE_AUTHORITY_REQUIRED','ACCEPTANCE_REVISION_CONFLICT','RUN_NOT_FOUND']);

function scopeChangeDetails(raw:unknown):DeliveryScopeChangedDetails|undefined {
  if(!object(raw)||raw.submission!=='not_sent'||raw.currentStatus!=='ready'||
    !['needs_plan','waiting_run','reviewing','needs_adjustment','not_checked'].some(status=>status===raw.requestedStatus)||
    typeof raw.currentScopeHash!=='string'||!/^[a-f0-9]{64}$/.test(raw.currentScopeHash)||
    typeof raw.requestedScopeHash!=='string'||!/^[a-f0-9]{64}$/.test(raw.requestedScopeHash)||raw.currentScopeHash===raw.requestedScopeHash||
    !Array.isArray(raw.changedFields)||raw.changedFields.length<1||raw.changedFields.length>2||
    !raw.changedFields.every(field=>field==='plan'||field==='acceptance')||raw.nextAction!=='retry_status_only_or_review_changed_scope')return;
  return {submission:raw.submission,currentStatus:raw.currentStatus,requestedStatus:raw.requestedStatus as DeliveryScopeChangedDetails['requestedStatus'],
    currentScopeHash:raw.currentScopeHash,requestedScopeHash:raw.requestedScopeHash,changedFields:[...new Set(raw.changedFields)],nextAction:raw.nextAction};
}

export function validateConversationEvent(value: unknown): ConversationEventInput {
  if (!object(value) || !nonempty(value.id,128) || !['text.delta','tool.started','tool.completed','tool.failed','canvas.focus','status'].includes(String(value.type))) fail('INVALID_EVENT','Conversation event is invalid');
  const input=value as Record<string,unknown>;
  let summaryEvidence:ConversationEvent['summaryEvidence'];
  if(input.summaryEvidence!==undefined) {
    if(input.type!=='status'||input.toolName!=='delivery.task_summary')
      throw new ApiError(400,'INVALID_SUMMARY_EVIDENCE','任务总结依据无效');
    summaryEvidence=validateSummaryEvidence(input.summaryEvidence);
  }
  const modelObservation=input.modelObservation===undefined?undefined:validateModelObservation(input.modelObservation);
  if(modelObservation&&input.type!=='status')fail('INVALID_MODEL_OBSERVATION','视觉观察必须单独登记');
  if(input.text!==undefined && typeof input.text!=='string') fail('INVALID_EVENT','Event text is invalid');
  if(input.toolName!==undefined && !nonempty(input.toolName,128)) fail('INVALID_EVENT','Tool name is invalid');
  for(const key of ['toolCallId','relatedRunId','commandId'])if(input[key]!==undefined&&!nonempty(input[key],128))fail('INVALID_EVENT','Event correlation is invalid');
  if(input.nodeIds!==undefined && (!Array.isArray(input.nodeIds) || input.nodeIds.length>100 || !input.nodeIds.every(id=>nonempty(id,128)))) fail('INVALID_EVENT','Event node IDs are invalid');
  if(input.type==='text.delta' && (typeof input.text!=='string' || !input.text.length)) fail('INVALID_EVENT','Text delta requires text');
  if(String(input.type).startsWith('tool.') && !input.toolName) fail('INVALID_EVENT','Tool event requires toolName');
  if(input.type==='canvas.focus' && (!Array.isArray(input.nodeIds) || !input.nodeIds.length)) fail('INVALID_EVENT','Canvas focus requires nodes');
  let problem:ConversationEvent['problem'];
  if(input.problem!==undefined) {
    const p=input.problem;
    if(input.type!=='tool.failed'||!object(p)||!nonempty(p.code,64)||!/^[A-Z0-9_]+$/.test(p.code)||!nonempty(p.message,3000)||!['not_sent','sent','unknown'].includes(String(p.submission))||typeof p.scope!=='string'||!/^[a-f0-9]{64}$/.test(p.scope))fail('INVALID_EVENT','失败原因结构无效');
    const p2=p as Record<string,string>;
    const known=input.toolName==='run_nodes'?executePreflight:input.toolName==='update_task_goal'?completionPreflight:graphEditTools.has(String(input.toolName))?graphEditPreflightCodes:undefined;
    if(p2.submission==='not_sent'&&!known?.has(p2.code))fail('INVALID_EVENT','未提交结论缺少受支持的前置校验依据');
    const details=p2.code==='DELIVERY_SCOPE_CHANGED'&&p2.submission==='not_sent'&&input.toolName==='update_task_goal'
      ?scopeChangeDetails(p2.details):undefined;
    problem={code:p2.code,message:redactDiagnostic(p2.message),submission:p2.submission as 'not_sent'|'sent'|'unknown',scope:p2.scope,...(details?{details}:{})};
  }
  const hasResolution=input.resolvesToolCallIds!==undefined||input.resolvesToolCalls!==undefined;
  let resolvesToolCalls:ConversationEvent['resolvesToolCalls'];
  if(hasResolution){
    if(input.type!=='tool.completed'||!(input.toolName==='run_nodes'&&input.relatedRunId||graphEditTools.has(String(input.toolName))&&input.commandId)||typeof input.resolutionScope!=='string'||!/^[a-f0-9]{64}$/.test(input.resolutionScope))fail('INVALID_EVENT','问题解决关联无效');
    if(input.resolvesToolCallIds!==undefined&&(!Array.isArray(input.resolvesToolCallIds)||input.resolvesToolCallIds.length<1||input.resolvesToolCallIds.length>100||!input.resolvesToolCallIds.every(id=>nonempty(id,128))))fail('INVALID_EVENT','问题解决关联无效');
    if(input.resolvesToolCalls!==undefined){
      if(!Array.isArray(input.resolvesToolCalls)||input.resolvesToolCalls.length<1||input.resolvesToolCalls.length>100||!input.resolvesToolCalls.every(ref=>object(ref)&&Object.keys(ref).every(key=>key==='runId'||key==='toolCallId')&&nonempty(ref.runId,128)&&nonempty(ref.toolCallId,128)))fail('INVALID_EVENT','问题解决来源关联无效');
      resolvesToolCalls=[...new Map((input.resolvesToolCalls as NonNullable<ConversationEvent['resolvesToolCalls']>).map(ref=>[JSON.stringify([ref.runId,ref.toolCallId]),{runId:ref.runId,toolCallId:ref.toolCallId}])).values()];
    }
    if((input.resolvesToolCallIds as string[]|undefined)?.length&&resolvesToolCalls&&new Set(input.resolvesToolCallIds as string[]).size+resolvesToolCalls.length>100)fail('INVALID_EVENT','问题解决关联过多');
  }
  if(input.resolutionScope!==undefined&&!hasResolution)fail('INVALID_EVENT','问题解决范围缺少关联');
  let readAssets:ConversationEvent['readAssets'];
  if(input.readAssets!==undefined) {
    if(input.type!=='tool.completed'||!['view_workspace_image','compare_workspace_images','read_workspace_document'].includes(String(input.toolName))||!Array.isArray(input.readAssets)||input.readAssets.length<1||input.readAssets.length>4)fail('INVALID_EVENT','读取回执无效');
    readAssets=(input.readAssets as unknown[]).map(raw=>{
      if(!object(raw)||!nonempty(raw.assetId,128)||!['image','document'].includes(String(raw.kind))||(raw.version!==undefined&&!(typeof raw.version==='string'&&nonempty(raw.version,128)||Number.isSafeInteger(raw.version)&&Number(raw.version)>0))||(raw.sha256!==undefined&&!(typeof raw.sha256==='string'&&/^[a-f0-9]{64}$/.test(raw.sha256))))fail('INVALID_EVENT','读取素材身份无效');
      const ref=raw as NonNullable<ConversationEvent['readAssets']>[number];return {assetId:ref.assetId,kind:ref.kind,...(ref.version!==undefined?{version:ref.version}:{}),...(ref.sha256?{sha256:ref.sha256}:{})};
    });
  }
  return {id:input.id as string,type:input.type as ConversationEvent['type'],...(modelObservation?{modelObservation}:{}),...(summaryEvidence?{summaryEvidence}:{}),...(input.text!==undefined?{text:input.text as string}:{}),...(input.toolName?{toolName:input.toolName as string}:{}),...(input.toolCallId?{toolCallId:input.toolCallId as string}:{}),...(input.relatedRunId?{relatedRunId:input.relatedRunId as string}:{}),...(input.commandId?{commandId:input.commandId as string}:{}),...(input.nodeIds?{nodeIds:input.nodeIds as string[]}: {}),...(problem?{problem}:{}),...(readAssets?{readAssets}:{}),...(input.resolvesToolCallIds?{resolvesToolCallIds:[...new Set(input.resolvesToolCallIds as string[])]}:{}),...(resolvesToolCalls?{resolvesToolCalls}:{}),...(hasResolution?{resolutionScope:input.resolutionScope as string}:{})};
}
