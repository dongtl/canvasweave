// API contract v0.1.0; update from the API release artifact.
export type OutputMode = 'series' | 'grid';
export type NodeType = string;
export type ConstantValue = { type: 'constant'; content: unknown };
export type RefValue = { type: 'ref'; content: string[] };
export type CollectionValue = { type: 'collection'; content: Array<ConstantValue | RefValue> };
export type InputValue = ConstantValue | RefValue | CollectionValue | { type: 'template'; content: string };
export interface AssetRef { assetId: string; version?: number; mimeType?: string }
/** An immutable file, optionally pinned to its currently selected canvas position. */
export interface DownloadItem {assetId:string;version?:number;contentId?:string}
export type DownloadRequest = {scope:'all'} | {scope:'selected';items:DownloadItem[]};
/** Resolve array selectors using the executor's Unicode decimal-index semantics. */
export function workflowArrayIndex(part:string):number|undefined {
  if(/^\d+$/.test(part))return Number(part);
  if(!/^\p{Decimal_Number}+$/u.test(part))return undefined;
  // Unicode decimal digits occupy consecutive groups of ten, including adjacent digit sets.
  const digits=Array.from(part,char=>{
    const point=char.codePointAt(0)!;
    let start=point;
    while(/\p{Decimal_Number}/u.test(String.fromCodePoint(start-1)))start--;
    return (point-start)%10;
  });
  return Number(digits.join(''));
}
export interface CanvasPositionRef extends AssetRef { contentId: string }
export type CanvasChatRef = CanvasPositionRef;
export interface CanvasOperationRequest {
  requestId:string; expectedRevision:number; node:WorkflowNode; edges?:WorkflowEdge[]; run:boolean;
  /** Ordered first occurrence of every previewed image position consumed by this operation. */
  expectedImages?:CanvasPositionRef[];
}
export interface CanvasImageVersion {
  id:string; assetId:string; assetVersion?:number; version:number;
  origin:'generated'|'upload'|'edit'|'layout'|'extracted';
  producerNodeId?:string; baseAssetId?:string; createdAt:string; candidate?:boolean;
}
export interface CanvasImageView {
  id:string; nodeId:string; output:string; index:number; label:string;
  current:CanvasImageVersion; versions:CanvasImageVersion[]; candidateCount:number; pendingNodeIds:string[];
}
export interface CanvasImageSelection {
  baseline:AssetRef; current:AssetRef; history:CanvasImageVersion[]; selectionRevision:number;
}
export interface CanvasUpdateItem {
  nodeId:string; label:string; nodeType:string; dependencies:string[]; modelCalls:number; localTasks:number; blockedReason?:string;
}
export interface CanvasUpdatePlan {
  scopeHash:string; contentId:string; source:CanvasImageVersion; items:CanvasUpdateItem[]; blockedReason?:string;
  modelSelection?:{token:string;version:number;catalogRevision:string|null;profiles:Array<{purpose:ModelPurpose;id:string|null;label:string|null;model:string|null}>};
}
export interface CanvasAction {
  kind:'edit'|'update'|'operation'; contentId?:string; baseAssetId?:string; sourceSelections:Record<string,AssetRef>;
  targetSelections?:Record<string,AssetRef>; retryOf?:string;
}
export type Locale = 'en' | 'zh-CN';
export interface ChatRequest { message: string; locale?: Locale; requestId?: string; nodeIds?: string[]; contextRefs?: AssetRef[]; canvasContext?: CanvasChatRef[]; replyTo?: string; continuedFromGoalId?:string; expectedGoalId?:string;reviewRequest?:{goalId:string;scopeHash:string;mode:DeliveryReviewMode} }
export interface GoalStep { id: string; title: string; titleSource?:'system'|'plan'; nodeIds: string[]; runIds: string[]; status: 'planned' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'interrupted' | 'needs_adjustment'; required?: boolean; reason?: string }
export interface GoalQuestion { id: string; text: string; options: string[]; nodeIds: string[]; status: 'open' | 'answered'; answer?: string; answeredBy?: string; createdAt: string; answeredAt?: string }
export interface WorkflowNode { id: string; type: NodeType; definitionVersion?: number; position: { x: number; y: number }; data: { label: string; config?: Record<string, unknown>; inputsValues?: Record<string, InputValue>; prompt?: string; assetId?: string; sourceIds?: string[]; [key: string]: unknown } }
export interface WorkflowEdge { sourceNodeID: string; targetNodeID: string; sourcePortID?: string; targetPortID?: string; id?: string }
export interface CanvasRelationship {id:string;kind:'execution'|'source';sourceNodeID:string;targetNodeID:string;inputName?:string;assetRefs?:AssetRef[];readOnly:boolean}
export interface Workflow { schemaVersion?: 1 | 2; nodes: WorkflowNode[]; edges: WorkflowEdge[] }
export interface NodeDefinition {
  type: string; version: number; label: string; category: string; description: string;
  inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown>;
  defaults: { config?: Record<string, unknown>; inputsValues?: Record<string, InputValue> };
  renderer?: string; ports?: Array<{ id: string; label: string }>; capabilities?: Record<string, unknown>;
}
export interface ResultRef { assetId: string; nodeId: string; version: number }
export interface Message { id: string; role: 'user' | 'assistant' | 'system'; text: string; refs: ResultRef[]; createdAt: string; runId?: string; contextRefs?: AssetRef[]; canvasContext?: CanvasChatRef[]; replyTo?: string }
export interface ConversationEvent {
  modelObservation?:ModelObservation;
  summaryEvidence?:{goalId:string;signature:string};
  id: string; taskId: string; runId: string; sequence: number;
  type: 'text.delta' | 'tool.started' | 'tool.completed' | 'tool.failed' | 'canvas.focus' | 'status';
  text?: string; toolName?: string; toolCallId?: string; relatedRunId?: string; commandId?: string; nodeIds?: string[]; createdAt: string;
  problem?: {code:string;message:string;submission:'not_sent'|'sent'|'unknown';scope:string;details?:DeliveryScopeChangedDetails};
  resolvesToolCallIds?: string[];
  resolvesToolCalls?: Array<{runId:string;toolCallId:string}>;
  resolutionScope?:string;
  readAssets?:Array<{assetId:string;version?:number|string;sha256?:string;kind:'image'|'document'}>;
}
export interface Task { creationSignature?:string; imageSelections?:Record<string,CanvasImageSelection>; id: string; title: string; requirement: string; outputMode?: OutputMode; count?: number; revision: number; graph: Workflow; messages: Message[]; createdAt: string; updatedAt: string }
export interface Asset { id: string; taskId: string; kind: 'source' | 'extracted' | 'generated' | 'layout' | 'export'; filename: string; mimeType: string; url: string; nodeId?: string; version?: number; sourceId?: string; page?: number; metadata: Record<string, unknown>; createdAt: string }
export interface Run { id: string; taskId: string; operation: 'chat' | 'delegate' | 'resume' | 'extract' | 'generate' | 'export' | 'execute'; scope?: 'node' | 'downstream' | 'all'; nodeId?: string; message?: string; status: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'interrupted'; error?: string; createdAt: string; updatedAt: string; inputRevision: number; inputAssets?: string[]; cancelRequestedAt?: string; parentRunId?: string; goalId?: string; agentTaskId?: string; resumeEventIds?: string[]; contextRefs?: AssetRef[]; canvasContext?: CanvasChatRef[]; planStepId?: string;
  /** Image nodes in the server-captured execute scope, including upstream dependencies. */
  imageNodeIds?: string[];
  targetNodeIds?:string[];
  canvasAction?:CanvasAction;
  /** Explicit user review admission; execution tools remain disabled for this chat. */
  deliveryReview?:{mode:DeliveryReviewMode;sourceGoalId:string;scopeHash:string};
  failure?:ExecutionFailure;
  /** Derived from durable completion/scope evidence; false means node-scoped uncertainty. */
  dispatchUnconfirmed?:boolean;
  /** Interaction language captured with the admitted chat intent and inherited by child runs. */
  locale?:Locale;
  /** Captured once by server-side admission; never supplied by a browser. */
  modelSnapshot?:ModelSelectionSnapshot;
}
export interface NodeRun {
  failure?:ExecutionFailure;
  modelReceipt?:ModelReceipt;
  id: string; runId: string; taskId: string; nodeId: string; nodeType: string; definitionVersion: number;
  status: 'running' | 'succeeded' | 'failed' | 'skipped' | 'unknown'; inputs: Record<string, unknown>; config?: Record<string, unknown>;
  outputs?: Record<string, unknown>; inputHash?: string; error?: string; startedAt: string; finishedAt?: string;
  /** Derived from the run's captured upstream graph versus the current canvas. */
  stale?: boolean;
  imageInputs?: Record<string,AssetRef>;
}
export type GraphOperation = { type: 'add_node'; node: WorkflowNode } | { type: 'update_node'; id: string; data?: Record<string, unknown>; unsetData?: string[]; position?: { x: number; y: number } } | { type: 'remove_node'; id: string } | { type: 'set_edges'; edges: WorkflowEdge[] } | { type: 'bind_input'; id: string; inputName: string; value: InputValue; sourcePortID?: string }
  | { type: 'set_positions'; positions: Array<{id: string; expectedPosition: WorkflowNode['position']; position: WorkflowNode['position']}> };
export interface WorkflowResource { id: string; name: string; graph: Workflow }
export interface ExecuteRequest {
  run: Run; task: Task; assets: Asset[]; nodeIds?: string[];
  reuseOutputs?:Record<string,Record<string,unknown>>;
  admission?: {source:'human'|'agent'; acceptanceRevision?:number; imageNodeIds?:string[]}
}
export interface ExecuteResponse { status: 'succeeded' | 'failed' | 'unknown' | 'interrupted'; message?: string; failure?:ExecutionFailure }

/** Trusted execution evidence, not permission to blindly replay a side effect. */
export interface ExecutionFailure {
  schemaVersion:1;code:string;category:'input'|'dependency'|'configuration'|'provider'|'internal'|'submission_unknown';
  phase:'validation'|'execution'|'persistence';submission:'not_sent'|'sent'|'unknown'|'local';
  recovery:'repair'|'diagnose'|'verify'|'human';message:string;nodeId?:string;inputHash?:string;
}

export type StructuralRule = 'media_type'|'count'|'independent'|'reference_coverage'|'current_inputs';
export type AcceptanceCheck = {id:string;description:string} & (
  {kind:'structural';rule:StructuralRule} | {kind:'visual';scope?:'output'|'sources'}
);
export interface AcceptanceItem {
  id:string; description:string; role:'intermediate'|'final'; mediaType:string; expectedCount:number;
  production:'independent'|'batch'; inputItemIds?:string[]; checks:AcceptanceCheck[];
}
export interface AcceptanceBinding {itemId:string; nodeId:string; output:string; indexes?:number[]}
export interface AcceptanceContract {
  schemaVersion:1; revision:number; sourceMessageIds:string[]; items:AcceptanceItem[]; bindings:AcceptanceBinding[];
}
export interface ImageIdentity {assetId:string;version:number|string;sourceHash:string}
export interface DeliveryAssignment {itemId:string;checkId:string;description:string;outputAssetIds?:string[];sourceAssetIds?:string[]}
export interface DeliveryBatch {id:string;images:ImageIdentity[];assignments:DeliveryAssignment[]}
export type DeliveryStatus = 'needs_plan'|'waiting_run'|'reviewing'|'needs_adjustment'|'not_checked'|'ready';
export interface DeliveryScopeChangedDetails {
  submission:'not_sent';currentStatus:'ready';requestedStatus:DeliveryStatus;
  currentScopeHash:string;requestedScopeHash:string;changedFields:Array<'plan'|'acceptance'>;
  nextAction:'retry_status_only_or_review_changed_scope';
}
export type DeliveryVerdict = 'passed'|'failed'|'not_checked';
export type DeliveryReviewMode = 'full'|'missing_only';
export interface DeliveryProvenance {sessionId:string;batchId:string}
export interface DeliveryIssue {code:string;message:string;itemId?:string;batchId?:string}
export interface DeliveryResult {itemId:string;checkId:string;verdict:DeliveryVerdict;findings:string[];reusedFrom?:DeliveryProvenance}
export interface DeliveryObservation {batchId:string;images:ImageIdentity[];reusedFrom?:DeliveryProvenance}
export interface DeliveryReview {batchId:string;results:DeliveryResult[];notCheckedReason?:string;reusedFrom?:DeliveryProvenance}
export interface StartDeliverySession {parentRunId:string;requestKind:'automatic'|'user_review';reviewMode?:DeliveryReviewMode}
export interface RecordDeliveryObservation {parentRunId:string;batchId:string;images:ImageIdentity[]}
export interface RecordDeliveryReview {parentRunId:string;batchId:string;results:DeliveryResult[];notCheckedReason?:string}
export interface DeliveryOutput {
  nodeId:string; output:string; assetId?:string; version?:number|string; sourceHash?:string; mimeType?:string; value?:unknown;
}
export interface DeliveryItem {
  id:string;description:string;outputs:DeliveryOutput[];
  /** The system finding, when present, is appended as the last finding. */
  checks:Array<AcceptanceCheck&{verdict:DeliveryVerdict;findings:string[];systemFindingCode?:'ACTUAL_REFERENCE_MISSING'}>;
  status:DeliveryStatus;findings:string[];
}
export interface DeliverySession {
  id:string;goalId:string;scopeHash:string;requirementsHash:string;attempt:number;status:DeliveryStatus;ownerRunId:string;
  batches:DeliveryBatch[];observations:DeliveryObservation[];reviews:DeliveryReview[];
  reviewMode?:DeliveryReviewMode;
  /** Results already judged in a partially reused batch. The next write supplies only remaining assignments. */
  reusedResults?:Array<Pick<DeliveryReview,'batchId'|'results'>>;
}
export interface DeliveryReport {
  /** Read-only execution index for checking process requirements as well as images. */
  executionEvidence?:Record<string,unknown>;
  goalId:string;acceptanceRevision:number|null;scopeHash:string;requirementsHash:string;status:DeliveryStatus;issues:DeliveryIssue[];
  items:DeliveryItem[];batches:DeliveryBatch[];requirements:Array<{messageId:string;text:string;contextRefs?:AssetRef[]}>;session?:DeliverySession;
  /** Audit fields returned only by an explicit goalId query. */
  acceptance?:AcceptanceContract;acceptanceHistory?:AcceptanceContract[];history?:DeliverySession[];
}
export interface Goal {id:string;taskId:string;parentRunId:string;requirement:string;status:string;plan:unknown[];constraints:unknown[];resumeCount:number;questions?:GoalQuestion[];createdAt:string;updatedAt:string;acceptance?:AcceptanceContract;continuedFromGoalId?:string}
export interface AgentTask {id:string;taskId:string;goalId:string;parentRunId:string;runId:string;requestId:string;role:string;title:string;instructions:string;context?:unknown;dependsOn:string[];inputRefs:string[];status:string;summary?:string;artifactRefs?:unknown[];proposal?:unknown;unresolved?:unknown;steering?:string[];resultSteeringRevision?:number;startedSteeringRevision?:number;attempts?:Array<{runId:string;status:string;summary?:string;artifactRefs?:unknown[]}>;createdAt:string;updatedAt:string}
export interface WorkspaceEntry {id:string;taskId:string;kind:string;title:string;content:string;refs:object[];status:string;createdAt:string;updatedAt:string}
export interface TaskEvent {id:string;taskId:string;sequence:number;type:string;source:string;runId?:string;goalId?:string;agentTaskId?:string;commandId?:string;data:unknown;createdAt:string}

export interface TaskWorkspace {goal:Goal|null;agentTasks:AgentTask[];entries:WorkspaceEntry[];events:TaskEvent[];semanticRevision:number;layoutRevision:number;delivery?:DeliveryReport}

export type ActivityStatus='queued'|'running'|'reviewing'|'needs_input'|'needs_adjustment'|'not_checked'|'needs_verification'|'ready'|'needs_plan'|'succeeded'|'failed'|'interrupted';
export interface ActivityIssue {id:string;code:string;message:string;state:'open'|'resolved'|'unconfirmed';submission:ExecutionFailure['submission'];phase?:'preflight'|'execution'|'review';runId?:string;nodeId?:string;toolCallId?:string;toolName?:string;createdAt:string;resolution?:string;needsUserAction:boolean;details?:DeliveryScopeChangedDetails}
export interface ActivitySource {id?:string;assetId:string;version:number|string;filename:string;mimeType:string;url:string;role:'uploaded'|'read'|'text_input'|'image_input'|'unknown';outputAssetIds:string[];evidence:string;attemptId?:string;page?:number}
export interface ActivityOutput {id:string;kind:'file'|'text';assetId?:string;value?:string;recordId?:string;version:number|string;filename:string;mimeType:string;url:string;nodeId?:string;itemId?:string;role?:'final'|'intermediate';nodePrompt?:string;missing:boolean;checks:Array<{description:string;verdict:DeliveryVerdict;findings:string[]}>}
export interface ActivityStage {id:string;title:string;titleSource?:'system'|'plan';status:string;reason?:string;runIds:string[];nodeIds:string[];attempts:Array<{id:string;runId:string;nodeId:string;nodeType:string;status:string;startedAt:string;inputs:string;config:string;outputs:string}>}
export type ActivityDelivery=Pick<DeliveryReport,'goalId'|'status'|'scopeHash'|'items'|'issues'>;
export interface ActivitySummary {id:string;goalId?:string;title:string;requirement:string;status:ActivityStatus;legacy:boolean;outputCount:number;pendingIssueCount:number;resolvedIssueCount:number;unresolvedSubmission:boolean;createdAt:string;updatedAt:string;canStop:boolean;canContinue:boolean;continueBlockedReason?:string;continuedFromGoalId?:string}
export interface ActivityDetail extends ActivitySummary {reportSignature?:string;requirements:Array<{messageId:string;text:string}>;runs:Run[];stages:ActivityStage[];outputs:ActivityOutput[];sources:ActivitySource[];issues:ActivityIssue[];openQuestions:GoalQuestion[];delivery?:ActivityDelivery;historyFrozen:boolean;currentInputsChanged:boolean;notices:string[];blockingActivityId?:string;review?:{available:boolean;blockedReason?:string;scopeHash:string;outputs:Array<{assetId:string;version:number|string;filename:string}>}}
export interface ActivityList {activities:ActivitySummary[];nextCursor?:string}
export type ModelPurpose = 'main'|'vision'|'imageGenerate'|'imageEdit';
export type ModelBindings = Record<ModelPurpose,string|null>;
export interface ModelProfile {
  id:string;label:string;connectionId:string;connectionRevision:string;provider:string;mode:'direct'|'gateway';
  baseUrl:string;gateway:{type?:string;version?:string;singleSubmission?:boolean};model:string;apiFlavor:string;
  revision:string;capabilitySource:string;capabilities:Record<string,unknown>;available?:boolean;
}
export interface ModelCatalog {schemaVersion:1;revision:string;profiles:ModelProfile[];defaults:ModelBindings;legacy:boolean;managerUrl:string|null}
export interface ModelSelectionSnapshot {schemaVersion:1;id:string;localOnly:boolean;catalogRevision?:string;bindingVersion?:number;bindings:Partial<ModelBindings>;profiles:Partial<Record<ModelPurpose,ModelProfile|null>>}
export interface ModelReceipt {requestedProvider:string;requestedModel:string;reportedProvider?:string|null;reportedModel?:string|null;
  profileId?:string;profileRevision?:string;providerRequestId?:string|null;evidenceBoundary:'provider_request'|'gateway_request';
  referenceHashes:string[];referenceCount:number;userPrompt:string;effectivePrompt:string;size:string|null;operation?:string;submission:'not_sent'|'sent'|'unknown'}
export interface ModelObservation {id:string;snapshotId:string;profileId:string;requestedProvider?:string;requestedModel:string;
  evidenceBoundary:'provider_request'|'gateway_request';images:Array<{assetId?:string;version?:number|string;sourceHash?:string;pixelsSha256:string;crop?:number[];documentImageIndex?:number}>;
  status:'submitted'|'observed'|'not_checked';submission:'not_sent'|'sent'|'unknown';observation?:string;providerRequestId?:string}
export interface ModelCheckRequest {requestId:string;profileId:string;capability:'tools'|'vision'|'generate'|'references'|'edit';live:boolean;maxCalls:number;catalogRevision:string}
export interface ModelCheck extends ModelCheckRequest {id:string;status:'running'|'succeeded'|'failed'|'unknown';createdAt:string;updatedAt:string;snapshot:ModelSelectionSnapshot;calls?:number;code?:string;image?:{sha256:string;width:number;height:number};receipt?:ModelReceipt}
export interface ModelSettings {version:number;bindings:ModelBindings;catalog:ModelCatalog;checks:ModelCheck[]}
