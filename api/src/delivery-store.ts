import {isDeepStrictEqual} from 'node:util';
import type {AcceptanceContract, DeliveryBatch, DeliveryReport, DeliveryResult, DeliveryReview, DeliverySession, Goal, ImageIdentity, RecordDeliveryObservation, RecordDeliveryReview, Run, StartDeliverySession} from './contracts.js';
import {currentChat} from './acceptance.js';
import {deriveDeliveryReport, type DeliveryData} from './delivery.js';
import {continuationEvidence} from './delivery-reuse.js';
import {ApiError, fail, nonempty, object, uuid} from './domain.js';
import {assertRunAuthority, event, type StoredDeliverySession, type Workspace} from './workspace.js';

export function sessionView({requestKey:_,...session}:StoredDeliverySession):DeliverySession {
  return session;
}

export function deliveryHistory(workspace:Workspace,goal:Goal):Pick<DeliveryReport,'acceptance'|'acceptanceHistory'|'history'> {
  const acceptanceHistory = workspace.events.flatMap(entry=>{
    if(entry.goalId!==goal.id || entry.type!=='goal.acceptance_updated') return [];
    const {previous} = entry.data as {previous?:AcceptanceContract};
    return previous?.schemaVersion===1?[previous]:[];
  });
  const history = (workspace.deliverySessions??[]).filter(session=>session.goalId===goal.id).map(sessionView);
  return {
    ...(goal.acceptance?{acceptance:goal.acceptance}:{}),
    ...(acceptanceHistory.length?{acceptanceHistory}:{}),
    history
  };
}

function owner(workspace:Workspace, data:DeliveryData, runId:unknown):Run {
  if(!nonempty(runId,128)) return fail('INVALID_DELIVERY_REQUEST','必须指定当前运行');
  const run = data.runs.find(candidate=>candidate.id===runId);
  if(!run) throw new ApiError(404,'RUN_NOT_FOUND','运行不属于当前项目');
  assertRunAuthority(workspace,run);
  if(run.status!=='running'||!['chat','resume'].includes(run.operation))
    throw new ApiError(409,'DELIVERY_RUN_INACTIVE','只有正在运行的协调对话或接续可以保存交付审阅');
  return run;
}

function result(data:DeliveryData, workspace:Workspace, session:StoredDeliverySession) {
  return {session:sessionView(session),report:deriveDeliveryReport({...data,sessions:(workspace.deliverySessions??[]).map(sessionView)})};
}

export function claimDeliverySession(workspace:Workspace,data:DeliveryData,input:StartDeliverySession) {
  if(!input||!['automatic','user_review'].includes(input.requestKind))
    return fail('INVALID_DELIVERY_REQUEST','审阅请求类型无效');
  if(input.reviewMode!==undefined && (input.requestKind!=='user_review'||!['full','missing_only'].includes(input.reviewMode)))
    return fail('INVALID_DELIVERY_REQUEST','显式审阅方式只适用于当前用户请求');
  const run = owner(workspace,data,input.parentRunId);
  const report = deriveDeliveryReport(data);
  if(run.deliveryReview&&(input.requestKind!=='user_review'||input.reviewMode!==run.deliveryReview.mode||report.scopeHash!==run.deliveryReview.scopeHash))
    return fail('ACTIVITY_SCOPE_CHANGED','已选择的成果版本或检查方式已变化，未提交检查，请重新选择',409);
  const message = input.requestKind==='user_review'?currentChat(data.task,data.runs,data.goal,run):undefined;
  if(input.requestKind==='user_review'&&!message)
    return fail('DELIVERY_USER_REVIEW_REQUIRED','重新审阅需要当前真实用户对话',409);
  const sessions = workspace.deliverySessions??=[];
  const requestKey = input.requestKind==='automatic' ? `auto:${report.scopeHash}` : `user-review:${run.id}:${report.scopeHash}`;
  const previous = sessions.find(candidate=>candidate.requestKey===requestKey);
  if(input.requestKind==='automatic' && report.issues.some(issue=>issue.code==='DELIVERY_REQUIREMENTS_CHANGED'))
    return fail('DELIVERY_REQUIREMENTS_CHANGED','有新的用户消息，请从当前用户对话重新审阅',409);
  if(previous) {
    if(previous.requirementsHash!==report.requirementsHash)
      return fail('DELIVERY_REQUIREMENTS_CHANGED','有新的用户消息，请从当前用户对话重新审阅',409);
    if((previous.reviewMode??'full')!==(input.reviewMode??'full'))
      return fail('IDEMPOTENCY_CONFLICT','此用户消息已经认领另一种审阅方式',409);
    return result(data,workspace,previous);
  }
  if(!report.batches.length || report.status==='waiting_run'||report.issues.some(issue=>issue.code==='EXECUTION_UNKNOWN'))
    return fail('DELIVERY_NOT_REVIEWABLE','当前没有可审阅的交付批次或执行结果仍未确认',409);
  const current = report.session;
  if(current && input.requestKind==='automatic') {
    // A user attempt already covers this scope. A later automatic request must not supersede it.
    return result(data,workspace,sessions.find(candidate=>candidate.id===current.id)!);
  }
  if(current?.status==='reviewing') {
    const holder = data.runs.find(candidate=>candidate.id===current.ownerRunId);
    if(holder?.status==='running'&&!holder.cancelRequestedAt)
      return fail('DELIVERY_SESSION_ACTIVE','这一审阅范围已经由当前运行认领',409);
  }
  const reused = message&&input.reviewMode==='missing_only'
    ? continuationEvidence(report,sessions,message,{data,review:run.deliveryReview})
    : {observations:[],reviews:[],reusedResults:[]};
  const session:StoredDeliverySession = {
    id:uuid(),goalId:data.goal.id,scopeHash:report.scopeHash,requirementsHash:report.requirementsHash,
    attempt:sessions.filter(candidate=>candidate.goalId===data.goal.id&&candidate.scopeHash===report.scopeHash).length+1,
    ownerRunId:run.id,status:'reviewing',batches:report.batches,observations:reused.observations,reviews:reused.reviews,requestKey,
    ...(input.reviewMode?{reviewMode:input.reviewMode}:{}),
    ...(reused.reusedResults.length?{reusedResults:reused.reusedResults}:{})
  };
  sessions.push(session);
  event(workspace,data.task.id,'delivery.session_started',{sessionId:session.id,attempt:session.attempt,scopeHash:session.scopeHash,
    ...(session.reviewMode?{reviewMode:session.reviewMode}:{})},
    {goalId:session.goalId,runId:run.id});
  return result(data,workspace,session);
}

function writableBatch(workspace:Workspace,data:DeliveryData,sessionId:string,input:{parentRunId:string;batchId:string}) {
  const run = owner(workspace,data,input?.parentRunId);
  const session = workspace.deliverySessions?.find(candidate=>candidate.id===sessionId);
  if(!session) throw new ApiError(404,'DELIVERY_SESSION_NOT_FOUND','审阅会话不存在');
  const report = deriveDeliveryReport(data);
  if(session.requirementsHash!==report.requirementsHash)
    throw new ApiError(409,'DELIVERY_REQUIREMENTS_CHANGED','用户需求已发生变化');
  if(session.ownerRunId!==run.id || session.goalId!==data.goal.id || session.scopeHash!==report.scopeHash ||
    session.id!==report.session?.id || report.status==='waiting_run'||report.issues.some(issue=>issue.code==='EXECUTION_UNKNOWN'))
    throw new ApiError(409,'DELIVERY_SESSION_STALE','审阅运行、会话或交付范围已变更');
  const batch = session.batches.find(candidate=>candidate.id===input.batchId);
  if(!batch) throw new ApiError(400,'INVALID_DELIVERY_BATCH','审阅批次未分配给该会话');
  return {session,batch};
}

function parsedImages(value:unknown):ImageIdentity[] {
  if(!Array.isArray(value)||!value.length||value.length>4) return fail('INVALID_DELIVERY_OBSERVATION','审阅素材身份无效');
  return value.map(image=>{
    if(!object(image)||!nonempty(image.assetId,128)||!nonempty(image.sourceHash,64)||!/^[a-f0-9]{64}$/.test(image.sourceHash)||
      !(nonempty(image.version,128)||(Number.isSafeInteger(image.version)&&Number(image.version)>0)))
      return fail('INVALID_DELIVERY_OBSERVATION','审阅素材身份无效');
    return {assetId:image.assetId,version:image.version as number|string,sourceHash:image.sourceHash};
  });
}

function resultKey({itemId,checkId}:Pick<DeliveryResult,'itemId'|'checkId'>) {
  return JSON.stringify([itemId,checkId]);
}

function parsedResults(assignments:DeliveryBatch['assignments'],value:unknown):DeliveryResult[] {
  if(!Array.isArray(value)||value.length!==assignments.length)
    return fail('INVALID_DELIVERY_RESULTS','审阅必须返回本批全部待检查条件');
  const byKey = new Map<string,DeliveryResult>();
  for(const decision of value) {
    if(!object(decision)||!nonempty(decision.itemId,128)||!nonempty(decision.checkId,128)||
      (decision.verdict!=='passed'&&decision.verdict!=='failed'&&decision.verdict!=='not_checked')||
      !Array.isArray(decision.findings)||!decision.findings.length||!decision.findings.every(finding=>nonempty(finding)))
      return fail('INVALID_DELIVERY_RESULTS','审阅结论或具体说明无效');
    const {itemId,checkId,verdict,findings}=decision;
    byKey.set(resultKey({itemId,checkId}),{itemId,checkId,verdict,findings});
  }
  return assignments.map(assignment=>{
    const entry = byKey.get(resultKey(assignment));
    if(!entry) return fail('INVALID_DELIVERY_RESULTS','审阅结论包含重复、缺失或未分配条件');
    return entry;
  });
}

function unchanged(previous:unknown,next:unknown) {
  if(!isDeepStrictEqual(previous,next)) throw new ApiError(409,'IDEMPOTENCY_CONFLICT','已记录的审阅动作不能被不同内容覆盖');
}

function open(session:DeliverySession) {
  if(session.status!=='reviewing') throw new ApiError(409,'DELIVERY_SESSION_FINISHED','该会话已结束');
}

export function saveDeliveryObservation(workspace:Workspace,data:DeliveryData,sessionId:string,input:RecordDeliveryObservation) {
  const {session,batch} = writableBatch(workspace,data,sessionId,input);
  const images = parsedImages(input.images);
  const existing = session.observations.find(observation=>observation.batchId===batch.id);
  if(existing) unchanged(existing.images,images);
  else {
    open(session);
    if(!isDeepStrictEqual(batch.images,images))
      return fail('INVALID_DELIVERY_OBSERVATION','观察素材与分配批次的当前身份不一致');
    if(session.reviews.some(review=>review.batchId===batch.id))
      return fail('DELIVERY_ACTION_FINISHED','该批次已经保存结论',409);
    session.observations.push({batchId:batch.id,images});
    event(workspace,data.task.id,'delivery.observed',{sessionId,batchId:batch.id},{goalId:session.goalId,runId:session.ownerRunId});
  }
  return result(data,workspace,session);
}

function finish(session:StoredDeliverySession) {
  const decisions = session.reviews.flatMap(review=>review.results);
  if(decisions.some(decision=>decision.verdict==='failed')) session.status='needs_adjustment';
  else if(session.batches.every(batch=>session.observations.some(observation=>observation.batchId===batch.id) &&
    session.reviews.some(review=>review.batchId===batch.id&&review.results.every(result=>result.verdict==='passed')))) session.status='ready';
  else session.status='not_checked';
}

export function saveDeliveryReview(workspace:Workspace,data:DeliveryData,sessionId:string,input:RecordDeliveryReview) {
  const {session,batch} = writableBatch(workspace,data,sessionId,input);
  const existing = session.reviews.find(review=>review.batchId===batch.id);
  if(existing?.reusedFrom) return fail('DELIVERY_ACTION_FINISHED','该批次已经保留已完成的结论',409);
  const copied = session.reusedResults?.find(row=>row.batchId===batch.id)?.results??[];
  const byKey = new Map(copied.map(row=>[resultKey(row),row]));
  const pending = parsedResults(batch.assignments.filter(assignment=>!byKey.has(resultKey(assignment))),input.results);
  const observed = session.observations.some(observation=>observation.batchId===batch.id);
  const reason = input.notCheckedReason;
  if(!observed && !batch.assignments.length) {
    if(!nonempty(reason)) return fail('INVALID_DELIVERY_RESULTS','无像素观察的空批次必须提供未检查原因');
  } else if(reason!==undefined) return fail('INVALID_DELIVERY_RESULTS','只有无像素观察的空批次可提交批次原因');
  for(const row of pending) byKey.set(resultKey(row),row);
  const review:DeliveryReview = {batchId:batch.id,results:batch.assignments.map(assignment=>byKey.get(resultKey(assignment))!),
    ...(reason?{notCheckedReason:reason.trim()}:{})};
  if(existing) unchanged(existing,review);
  else {
    open(session);
    if(pending.some(result=>result.verdict!=='not_checked')&&!observed)
      return fail('DELIVERY_OBSERVATION_REQUIRED','请先保存本批真实像素观察',409);
    session.reviews.push(review);
    if(session.reviews.length===session.batches.length) finish(session);
    event(workspace,data.task.id,'delivery.reviewed',{sessionId,batchId:batch.id,status:session.status},{goalId:session.goalId,runId:session.ownerRunId});
  }
  return result(data,workspace,session);
}

export function closeDeliveryOwner(workspace:Workspace,run:Run) {
  if(run.status==='running'&&!run.cancelRequestedAt) return;
  for(const session of workspace.deliverySessions??[]) {
    if(session.ownerRunId!==run.id||session.status!=='reviewing') continue;
    finish(session);
    event(workspace,run.taskId,'delivery.owner_finished',{sessionId:session.id,status:session.status},{goalId:session.goalId,runId:run.id});
  }
}
