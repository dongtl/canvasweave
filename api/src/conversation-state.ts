import type {Asset, AssetRef, CanvasChatRef, CanvasImageView, ChatRequest, Goal, GoalStep, NodeRun, Run, Task, Workflow} from './contracts.js';
import {ApiError, nonempty, object} from './domain.js';
import {nodeResultIsStale} from './workflow-staleness.js';
import {normalizeLocale} from './locale.js';

export function chatRequest(input: Record<string, unknown>): ChatRequest {
  const locale=normalizeLocale(input.locale);
  if (!nonempty(input.message)) throw new ApiError(400, 'INVALID_MESSAGE', '请填写消息');
  for (const key of ['requestId', 'replyTo', 'continuedFromGoalId', 'expectedGoalId']) if (input[key] !== undefined && !nonempty(input[key], 128))
    throw new ApiError(400, 'INVALID_MESSAGE', '消息或问题编号无效');
  if (input.nodeIds !== undefined && (!Array.isArray(input.nodeIds) || input.nodeIds.length > 100 || !input.nodeIds.every(id => nonempty(id,128))))
    throw new ApiError(400, 'INVALID_MESSAGE', '引用节点无效');
  if (input.contextRefs !== undefined && (!Array.isArray(input.contextRefs) || input.contextRefs.length > 100 ||
    !input.contextRefs.every(ref => object(ref) && nonempty(ref.assetId,128) &&
      (ref.version === undefined || (Number.isSafeInteger(ref.version) && Number(ref.version) > 0)))))
    throw new ApiError(400, 'INVALID_MESSAGE', '引用素材版本无效');
  const rawContext=input.canvasContext;
  if(rawContext!==undefined && (!Array.isArray(rawContext) || rawContext.length>100 ||
      !rawContext.every(ref=>object(ref) && nonempty(ref.contentId) && nonempty(ref.assetId,128) &&
        (ref.version===undefined || (Number.isSafeInteger(ref.version) && Number(ref.version)>0)))))
    throw new ApiError(400,'INVALID_CANVAS_CONTEXT','引用的画布图片位置无效');
  const canvasContext=(rawContext as CanvasChatRef[]|undefined)?.map(ref=>({
    contentId:ref.contentId,assetId:ref.assetId,...(ref.version!==undefined?{version:ref.version}:{})
  }));
  let reviewRequest:ChatRequest['reviewRequest'];
  if(input.reviewRequest!==undefined) {
    const raw=input.reviewRequest;
    if(!object(raw)||!nonempty(raw.goalId,128)||!nonempty(raw.scopeHash,128)||!['full','missing_only'].includes(String(raw.mode)))throw new ApiError(400,'INVALID_MESSAGE','已有成果检查范围无效');
    reviewRequest={goalId:raw.goalId as string,scopeHash:raw.scopeHash as string,mode:raw.mode as 'full'|'missing_only'};
  }
  return {message: input.message, ...(locale?{locale}:{}), ...(input.requestId ? {requestId:input.requestId as string} : {}),
    ...(canvasContext?.length ? {canvasContext} : {}),
    nodeIds: [...new Set((input.nodeIds ?? []) as string[])],
    contextRefs: ((input.contextRefs ?? []) as AssetRef[]).map(ref => ({assetId:ref.assetId,...(ref.version !== undefined ? {version:ref.version} : {})})),
    ...(input.replyTo ? {replyTo:input.replyTo as string} : {}),...(input.continuedFromGoalId?{continuedFromGoalId:input.continuedFromGoalId as string}:{}),...(input.expectedGoalId?{expectedGoalId:input.expectedGoalId as string}:{}),...(reviewRequest?{reviewRequest}:{})};
}

export function resolveChatRefs(refs: AssetRef[], assets: Asset[]): AssetRef[] {
  const ids = new Set<string>();
  return refs.map(ref => {
    const asset = assets.find(asset => asset.id === ref.assetId);
    if (!asset) throw new ApiError(400, 'ASSET_NOT_FOUND', '引用素材不属于当前项目');
    if (ids.has(ref.assetId)) throw new ApiError(400, 'INVALID_REFERENCE', '同一素材被重复引用');
    ids.add(ref.assetId);
    if (ref.version !== undefined && ref.version !== asset.version)
      throw new ApiError(409, 'ASSET_VERSION_CONFLICT', '引用的图片版本已变化，请重新选择');
    return {assetId:asset.id,...(asset.version !== undefined ? {version:asset.version} : {}),mimeType:asset.mimeType};
  });
}

export function resolveCanvasChatRefs(refs:CanvasChatRef[], images:CanvasImageView[], nodes:string[], files:AssetRef[]):CanvasChatRef[] {
  const used=new Set<string>();
  return refs.map(ref=>{
    const view=images.find(image=>image.id===ref.contentId);
    const file=files.find(file=>file.assetId===ref.assetId);
    if(!view || used.has(view.id) || !nodes.includes(view.nodeId) || !file ||
       !view.versions.some(version=>version.assetId===ref.assetId && version.assetVersion===ref.version) ||
       file.version!==ref.version)
      throw new ApiError(400,'INVALID_CANVAS_CONTEXT','所选位置、节点或素材版本不匹配，请重新选择图片');
    used.add(view.id);
    return {contentId:view.id,...file};
  });
}

export function normalizeGoalPlan(plan: unknown[], graph?: Workflow, runs?: Run[], goalId?: string): GoalStep[] {
  const ids = new Set<string>();
  return plan.map((value,index) => {
    const raw = typeof value === 'string' ? {title:value} : value;
    if (!object(raw) || !nonempty(raw.title,500)) throw new ApiError(400,'INVALID_PLAN','计划步骤需要标题');
    const id = raw.id ?? `step-${index+1}`;
    if (!nonempty(id,128) || ids.has(id)) throw new ApiError(400,'INVALID_PLAN','计划步骤编号重复或无效');
    ids.add(id);
    const nodeIds = raw.nodeIds ?? [], runIds = raw.runIds ?? [];
    if (![nodeIds,runIds].every(list=>Array.isArray(list) && list.every(item=>nonempty(item,128))) ||
      (raw.required !== undefined && typeof raw.required !== 'boolean'))
      throw new ApiError(400,'INVALID_PLAN','计划中的节点、运行或必需标记无效');
    if (graph && (nodeIds as string[]).some(id=>!graph.nodes.some(node=>node.id===id)))
      throw new ApiError(400,'INVALID_PLAN','计划引用了不存在的画布节点');
    if (runs && (runIds as string[]).some(id=>!runs.some(run=>run.id===id && run.goalId===goalId)))
      throw new ApiError(400,'INVALID_PLAN','计划引用了其他目标或不存在的运行');
    const status = raw.status === 'completed' ? 'succeeded' : raw.status === 'in_progress' ? 'running' : raw.status;
    // Admission supplies a graph and treats incoming text as authored; stored server tags survive projection.
    return {id,title:raw.title,...(!graph&&raw.titleSource==='system'?{titleSource:'system' as const}:{}),nodeIds:[...new Set(nodeIds as string[])],runIds:[...new Set(runIds as string[])],
      status: ['running','succeeded','failed','unknown','interrupted','needs_adjustment'].includes(String(status)) ? status as GoalStep['status'] : 'planned',
      required:raw.required !== false};
  });
}

export function executionNodeIds(run: Run, graph: Workflow): string[] {
  if(run.targetNodeIds)return run.targetNodeIds;
  if (!run.nodeId || run.scope === 'all') return graph.nodes.map(node => node.id);
  if (run.scope === 'node') return [run.nodeId];
  const included = new Set<string>();
  const visit = (id: string) => {
    if (included.has(id)) return;
    included.add(id);
    for (const edge of graph.edges) if (edge.sourceNodeID === id) visit(edge.targetNodeID);
  };
  visit(run.nodeId);
  return [...included];
}

export function projectGoal(goal: Goal, task: Task, runs: Run[], captured: Map<string, Workflow>,records:NodeRun[]=[]): Goal {
  // Legacy plans remain readable; all newly submitted plans use the normalized form.
  let steps: GoalStep[];
  try { steps = normalizeGoalPlan(goal.plan); } catch { return goal; }
  const ownedRuns=new Map(runs.filter(run=>run.goalId===goal.id).map(run=>[run.id,run]));
  const byRun=new Map<string,Map<string,NodeRun>>(), latestByNode=new Map<string,NodeRun>();
  for(const record of [...records].sort((a,b)=>a.startedAt.localeCompare(b.startedAt))){
    if(!ownedRuns.has(record.runId))continue;
    const nodes=byRun.get(record.runId)??new Map<string,NodeRun>();
    nodes.set(record.nodeId,record);byRun.set(record.runId,nodes);
    latestByNode.set(record.nodeId,record);
  }
  return {...goal,plan:steps.map(step => {
    const linkedByPlan=step.runIds.length>0;
    if(!step.runIds.length && step.nodeIds.length){
      const inferred=step.nodeIds.flatMap(id=>{const record=latestByNode.get(id);return record?[record.runId]:[];});
      step={...step,runIds:[...new Set(inferred)]};
      if(!step.runIds.length)return {...step,status:'planned'};
    }
    if(!step.runIds.length)return step;
    const linked = [...ownedRuns.values()].filter(run=>step.runIds.includes(run.id)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
    const latest = linked.at(-1);
    if (!latest) return {...step,status:'needs_adjustment',reason:'执行记录不可用'};
    const pending = linked.find(run=>run.status==='queued'||run.status==='running');
    const unknown = linked.find(run=>run.status==='unknown');
    if (unknown) return {...step,status:'unknown',reason:'已有执行结果尚未确认'};
    if (pending) return {...step,status:'running',reason:pending.status==='queued'?'等待执行':'正在执行'};
    type Outcome=Pick<GoalStep,'status'|'reason'>;
    const outcomes=new Map<string,{startedAt:string;result:Outcome}>();
    for(const run of linked){
      const graph=captured.get(run.id), nodes=byRun.get(run.id);
      const targets=run.operation==='execute'&&graph?executionNodeIds(run,graph):run.targetNodeIds??(run.nodeId?[run.nodeId]:[]);
      const hasNodeFailure=nodes&&[...nodes.values()].some(record=>record.status!=='succeeded');
      const completedScope=linkedByPlan && run.status==='succeeded' && targets.length>1 &&
        targets.every(id=>step.nodeIds.includes(id)) && targets.some(id=>nodes?.get(id)?.status==='succeeded');
      for(const id of new Set([...targets,...(nodes?.keys()??[])])){
        const record=nodes?.get(id);
        const startedAt=record?.startedAt??run.createdAt;
        const previous=outcomes.get(id);
        if(previous && previous.startedAt>startedAt)continue;
        let status:GoalStep['status']=record?.status==='skipped'?'planned':record?.status??'planned';
        let reason=record?.error;
        if(run.status==='failed'||run.status==='interrupted'){
          if(!record||!hasNodeFailure||record.status==='skipped'){status=run.status;reason=run.error;}
        }else if(record?.status==='skipped' && completedScope && targets.includes(id)){
          // A successful workflow records unselected conditional branches as skipped.
          // This completes the workflow step, without producing an individual skipped output.
          status='succeeded';
        }else if(!nodes && run.status==='succeeded' && graph){
          // Older executions only stored a run result. Its captured scope bounds what it proves.
          status='succeeded';
        }
        if(status==='succeeded' && (record?.stale??(!graph||nodeResultIsStale(graph,task.graph,id)))){
          status='needs_adjustment';reason='节点或上游输入已修改，旧结果仍保留';
        }
        outcomes.set(id,{startedAt,result:{status,reason}});
      }
    }
    const required=step.nodeIds.length?step.nodeIds:[...outcomes.keys()];
    if(!required.length)return {...step,status:latest.status,reason:latest.error};
    const results=required.map(id=>outcomes.get(id)?.result??{status:'planned' as const});
    for(const status of ['unknown','running','failed','interrupted','needs_adjustment','planned'] as const){
      const blocker=results.find(result=>result.status===status);
      if(blocker)return {...step,...blocker};
    }
    return {...step,status:'succeeded'};
  })};
}

/** A model's early completed update is not the outcome of its final reply. */
export function successfulFinalReply(goal:Goal,runs:Run[]):boolean {
  return runs.filter(r=>r.goalId===goal.id&&['chat','resume'].includes(r.operation)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)).at(-1)?.status==='succeeded';
}

export function linkExecution(goal: Goal, run: Run, task: Task, requestedStep?: string) {
  const steps = normalizeGoalPlan(goal.plan);
  const nodeIds = executionNodeIds(run,task.graph);
  let step = requestedStep ? steps.find(step=>step.id===requestedStep)
    : steps.find(step=>nodeIds.length && nodeIds.every(id=>step.nodeIds.includes(id)));
  if (requestedStep && !step) throw new ApiError(400,'PLAN_STEP_NOT_FOUND','计划步骤不存在，请读取当前目标');
  if (!step) {
    step = {id:`execution-${run.nodeId ?? 'workflow'}`,title:run.nodeId ? task.graph.nodes.find(node=>node.id===run.nodeId)!.data.label : '运行工作流',
      ...(!run.nodeId?{titleSource:'system' as const}:{}),
      nodeIds,runIds:[],status:'planned',required:true};
    if (steps.some(old=>old.id===step!.id)) step.id += '-' + run.id;
    steps.push(step);
  }
  step.nodeIds = [...new Set([...step.nodeIds,...nodeIds])];
  step.runIds = [...new Set([...step.runIds,run.id])];
  run.planStepId = step.id;
  goal.plan = steps;
  goal.status = 'waiting_run';
}

export function assertGoalComplete(goal: Goal, runs: Run[], agentTasks: Array<{goalId:string;status:string}>) {
  const pending = runs.some(run=>run.goalId===goal.id && ['execute','delegate'].includes(run.operation) && ['queued','running','unknown'].includes(run.status));
  const blockedSteps = (goal.plan as GoalStep[]).some(step=>step.required!==false &&
    (step.nodeIds?.length || step.runIds?.length) && step.status!=='succeeded');
  if (pending || blockedSteps || agentTasks.some(task=>task.goalId===goal.id && ['queued','running','waiting_dependencies','failed','needs_adjustment'].includes(task.status)) ||
    goal.questions?.some(question=>question.status==='open'))
    throw new ApiError(409,'GOAL_NOT_READY','目标仍有待处理的执行、变更或问题，请读取当前状态后继续');
}
