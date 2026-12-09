import {readWorkspace,writeWorkspace,event,active,assertActive,assertRunAuthority,ensureGoal,versions,checkRevision,type Workspace} from './workspace.js';
import { mkdir } from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {LocalFileStore,type FileStore,type StorageLocation} from './files.js';
import { dirname,join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {canvasAuthority,executeCanvasCommand,hasUnresolvedCanvasEdit,unresolvedEditMessage,type CanvasCommand} from './canvas-store.js';
import {imageAsset,withSelection} from './canvas-images.js';
import {pinnedAncestors,updatePlan} from './canvas-updates.js';
import {loadNodeRecords,loadRunEvidence,markUnconfirmedDispatch,readCanvas,unconfirmedDispatchRuns} from './node-records.js';
import {workflowArrayIndex} from './contracts.js';
import type { Asset, AssetRef, ChatRequest, Goal, GoalQuestion, ConversationEvent, Locale, NodeRun, Run, Task, WorkflowResource, ExecuteRequest, StartDeliverySession, RecordDeliveryObservation, RecordDeliveryReview } from './contracts.js';
import type {DeliveryScopeChangedDetails,ExecutionFailure} from './contracts.js';
import {executionNodeIds,resolveChatRefs, resolveCanvasChatRefs,normalizeGoalPlan,projectGoal,linkExecution,assertGoalComplete,successfulFinalReply} from './conversation-state.js';
import { ApiError, applyOperations, object, uuid, now, validateAssetValues, validateMaterialRefs, type ConversationEventInput,type SummaryEvidence } from './domain.js';
import { nodeResultIsStale } from './workflow-staleness.js';
import { SQLiteDb, type Db, type Row } from './database.js';
import { migrateDatabase } from './migrations.js';
import { projectTask, projectAsset, projectRun, projectResource, recordRunEvent } from './database-projections.js';
import { silentLogger, type AppLogger } from './logging.js';
import {seedPromptResources, listPromptResources, getPromptResource} from './prompt-resources.js';
import {validateWorkspaceReferences} from './workspace-references.js';
import {assetIds,admitImageExecution, applyAcceptance, deliveryRecords} from './acceptance.js';
import {deriveDeliveryReport, executionImageNodeIds, goalImageWorkRequired, isImageNode, type DeliveryData} from './delivery.js';
import {claimDeliverySession, closeDeliveryOwner, deliveryHistory, saveDeliveryObservation, saveDeliveryReview, sessionView} from './delivery-store.js';
import {listActivities,activityDetail,activityDiagnostics,loadActivityData,type ActivityQuery} from './activity-store.js';
import {executionEvidenceScope,projectActivity,projectToolIssues} from './activity.js';
import {graphEditEvidenceScopes} from './graph-edit-evidence.js';
import {normalizeLocale} from './locale.js';
import {ModelService,requiredModelPurposes,localModelSnapshot} from './models.js';
import type {ModelCheck,ModelCheckRequest} from './contracts.js';
import {canvasRelationships,canvasContext,canvasChanges,recordCanvasChanges,type CanvasActor,type CanvasContextQuery,type CanvasChangesQuery} from './canvas-context.js';

export interface TaskRevision { taskId: string; revision: number; reason: string; recordedAt: string; task: Task }
export interface RunEvent { runId: string; taskId: string; sequence: number; status: Run['status']; recordedAt: string; reason: string; error?: string; run: Run }
export interface ResourceVersion { resourceId: string; version: number; recordedAt: string; resource: WorkflowResource }
export interface StoreOptions {
  databasePath?: string;
  databaseAutoMigrate?: boolean;
  logger?: AppLogger;
  deferRecovery?: boolean;
  fileStore?:FileStore;
  models?:ModelService;
}

const parse = <T>(row: Row | undefined): T | undefined => row ? JSON.parse(row.body) as T : undefined;
const executionOperation=(operation:Run['operation'])=>!['chat','delegate','resume'].includes(operation);
const dispatchPending='执行端的处理结果尚未确认，请核实原运行后再提交。';
const revisionRecord = (row: Row): TaskRevision => ({taskId:row.task_id,revision:Number(row.revision),reason:row.reason,recordedAt:row.recorded_at,task:JSON.parse(row.body)});

export class Store {
  private constructor(private db: Db,private files:FileStore,private models?:ModelService) {}
  static async open(options: StoreOptions) {
    const logger=options.logger??silentLogger;
    const started=performance.now();
    logger.info('database.initializing','正在初始化 SQLite 数据库',{autoMigrate:options.databaseAutoMigrate??true});
    const path=options.databasePath??'./data/media-workflow.sqlite';
    await mkdir(dirname(path),{recursive:true});
    const db=new SQLiteDb(path);
    try {
      await migrateDatabase(db,options.databaseAutoMigrate??true,logger);
      await seedPromptResources(db);
      const store=new Store(db,options.fileStore??new LocalFileStore(join(dirname(path),'files')),options.models);
      if (!options.deferRecovery) await store.interruptOrphans();
      logger.info('database.ready','SQLite 数据库已就绪',{durationMs:Math.round(performance.now()-started)});
      return store;
    } catch (error) {
      logger.error('database.init_failed','业务数据库初始化失败',{error,durationMs:Math.round(performance.now()-started)});
      try { await db.close(); } catch(closeError) { logger.warn('database.close_failed','数据库初始化失败后的资源释放异常',{error:closeError}); }
      throw error;
    }
  }
  async close() { await this.db.close(); }
  private requireModels(){if(!this.models)throw new ApiError(503,'MODEL_SERVICE_UNAVAILABLE','模型设置需要 Agent 服务');return this.models;}
  async modelSettings(){const models=this.requireModels();return this.db.transaction(db=>models.settings(db));}
  async saveModelSettings(input:unknown){const models=this.requireModels();return this.db.transaction(db=>models.save(db,input));}
  async registerModelConnection(input:unknown){return this.requireModels().registerConnection(input);}
  async modelConnectionGuidance(input:unknown){return this.requireModels().connectionGuidance(input);}
  async modelCheck(id:string):Promise<ModelCheck|undefined>{const row=await this.db.one(`SELECT body FROM ${this.db.table('media_workflow_model_checks')} WHERE id=?`,[id]);return row?JSON.parse(row.body):undefined;}
  async checkModel(input:unknown){
    const models=this.requireModels();const started=await this.db.transaction(db=>models.beginCheck(db,input));
    if(!started.created)return started.check;
    const result=await models.performCheck(started.check);
    await this.db.exec(`UPDATE ${this.db.table('media_workflow_model_checks')} SET status=?,body=? WHERE id=?`,[result.status,JSON.stringify(result),result.id]);
    return result;
  }
  async listActivities(taskId:string,query:ActivityQuery={}) {return this.db.transaction(db=>listActivities(db,taskId,query));}
  async activityDetail(taskId:string,id:string) {return this.db.transaction(db=>activityDetail(db,taskId,id));}
  async activityDiagnostics(taskId:string,id:string,query:ActivityQuery={}) {return this.db.transaction(db=>activityDiagnostics(db,taskId,id,query));}
  async listPromptResources(query = '', category = '') { return listPromptResources(this.db, query, category); }
  async getPromptResource(key: string) { return getPromptResource(this.db, key); }
  private async readTask(db:Db,id:string) {
    const task=parse<Task>(await db.one(`SELECT body FROM ${db.table('media_workflow_tasks')} WHERE id=? AND deleted_at IS NULL`,[id]));
    if(!task)throw new ApiError(404,'TASK_NOT_FOUND','Task does not exist');
    return task;
  }
  async projectSnapshot(taskId:string) {
    return this.db.transaction(async db=>{
      const task=await this.readTask(db,taskId);
      const runs=await this.runsFor(db,taskId);
      const state=await readCanvas(db,task,runs);
      return {task,assets:state.assets.sort((a,b)=>a.createdAt.localeCompare(b.createdAt)),
        runs,nodeRuns:state.records,canvasImages:state.images,canvasRelationships:canvasRelationships(task,state.assets)};
    });
  }
  async canvasContext(taskId:string,query:CanvasContextQuery){
    return this.db.transaction(async db=>{
      const task=await this.readTask(db,taskId),workspace=await readWorkspace(db,taskId);
      const {runs,captured}=await loadRunEvidence(db,taskId);
      await markUnconfirmedDispatch(db,taskId,runs);
      for(const run of runs)if(run.operation==='execute'&&run.imageNodeIds===undefined&&captured.has(run.id))
        run.imageNodeIds=executionImageNodeIds(captured.get(run.id)!,run);
      const state=await readCanvas(db,task,runs,{captured,workspace});
      const goal=workspace.goal&&projectGoal(workspace.goal,task,runs,captured,state.records);
      const diagnostics=goal&&!['completed','stopped'].includes(goal.status)?await this.goalToolIssues(db,taskId,goal,runs):[];
      return canvasContext(task,state,{...workspace,goal},query,diagnostics);
    });
  }
  private async goalToolIssues(db:Db,taskId:string,goal:Goal,runs:Run[]) {
    const rows=await db.many(`SELECT e.body FROM ${db.table('media_workflow_conversation_events')} e
      JOIN ${db.table('media_workflow_runs')} r ON r.id=e.run_id
      WHERE e.task_id=? AND json_extract(r.body,'$.goalId')=? AND
        ((e.type='tool.failed' AND json_type(e.body,'$.problem')='object') OR
          (e.type='tool.completed' AND (json_type(e.body,'$.resolvesToolCallIds')='array' OR json_type(e.body,'$.resolvesToolCalls')='array'))) ORDER BY e.sequence`,[taskId,goal.id]);
    return projectToolIssues(rows.map(row=>JSON.parse(row.body) as ConversationEvent),runs.filter(run=>run.goalId===goal.id))
      .filter(issue=>issue.state==='open');
  }
  async canvasChanges(taskId:string,query:CanvasChangesQuery){
    return this.db.transaction(async db=>{await this.readTask(db,taskId);return canvasChanges(await readWorkspace(db,taskId),query,query.nodeId?new Set([query.nodeId]):undefined);});
  }
  async canvasImages(taskId:string,auth?:{parentRunId?:string}) {
    return this.db.transaction(async db=>{
      const task=await this.readTask(db,taskId);
      if(auth)await canvasAuthority(db,task,auth.parentRunId,false);
      return (await readCanvas(db,task)).images;
    });
  }
  async canvasPlan(taskId:string,contentId:string) {
    return this.db.transaction(async db=>{
      const state=await readCanvas(db,await this.readTask(db,taskId));
      const plan=updatePlan(state,contentId,state.runs);
      if(this.models)plan.modelSelection=await this.models.preview(db,plan.items.some(item=>item.modelCalls>0));
      return {plan};
    });
  }
  async canvasCommand(taskId:string,kind:CanvasCommand,resource:string,input:Record<string,any>,internal=false,locale?:Locale) {
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,taskId);
      return executeCanvasCommand(db,task,kind,resource,input,internal,{
        verifyImage:async asset=>{
          const location=asset.metadata.storage as StorageLocation|undefined;
          const data=await this.files.read(asset.id,location).catch(()=>{throw new ApiError(409,'CANVAS_FILE_UNAVAILABLE','所选图片文件当前不可读取');});
          const validHeader=asset.mimeType==='image/png'?data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):
            asset.mimeType==='image/jpeg'?data[0]===255&&data[1]===216:asset.mimeType==='image/webp'?data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP':data.length>0;
          if(!validHeader||location?.sha256&&createHash('sha256').update(data).digest('hex')!==location.sha256)
            throw new ApiError(409,'CANVAS_FILE_UNAVAILABLE','所选图片格式或文件内容与登记信息不符');
        },
        task:(next,reason,before)=>this.persistTask(db,task.id,task.revision,next,reason,undefined,{kind:internal?'assistant':'human',...(internal&&typeof input.parentRunId==='string'?{runId:input.parentRunId}:{})},input.requestId,Object.fromEntries(before.images.map(view=>[view.id,{assetId:view.current.assetId,...(view.current.assetVersion!==undefined?{version:view.current.assetVersion}:{})}]))),
        run:(run,snapshot)=>{
          // Presentation headers do not enter the command fingerprint: an exact
          // resend keeps the original run even after the UI language changes.
          if(!internal&&!run.canvasAction?.retryOf&&locale)run.locale=locale;
          if(this.models&&kind==='update'&&typeof input.modelSelectionToken!=='string')throw new ApiError(409,'CANVAS_MODEL_CHANGED','请重新预览模型选择后确认更新');
          return this.persistRun(db,run,snapshot,internal?run.parentRunId:undefined,kind==='update'?input.modelSelectionToken:undefined);
        }
      });
    });
  }
  async workspace(taskId:string) {
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,taskId);
      const workspace=await readWorkspace(db,taskId);
      const {commands,goals,deliverySessions,activityClosures,imageVersionNumbers,...visible}=workspace;
      if(!visible.goal) return visible;
      const data=await this.loadDeliveryData(db,task,workspace,visible.goal);
      return {...visible,goal:projectGoal(visible.goal,task,data.runs,data.captured,data.records),delivery:deriveDeliveryReport(data)};
    });
  }
  private async loadGoalEvidence(db:Db,task:Task,workspace:Workspace) {
    const {runs,captured}=await loadRunEvidence(db,task.id);
    return {runs,captured,records:await loadNodeRecords(db,task,runs,{captured,workspace})};
  }
  private deliveryData(task:Task,workspace:Workspace,goal:Goal,evidence:Awaited<ReturnType<Store['loadGoalEvidence']>>,assets:Asset[]) {
    const {runs,captured}=evidence;
    const imageRequired=goalImageWorkRequired(task,goal,workspace.goals,runs,captured,workspace.events);
    return {task,goal,goals:workspace.goals,...evidence,imageRequired,semanticRevision:workspace.semanticRevision,
      sessions:(workspace.deliverySessions??[]).map(sessionView),assets};
  }
  private async loadDeliveryData(db:Db,task:Task,workspace:Workspace,goal:Goal) {
    const evidence=await this.loadGoalEvidence(db,task,workspace);
    return this.deliveryData(task,workspace,goal,evidence,goal.acceptance?await this.assetsFor(db,task.id):[]);
  }
  async deliveryReport(taskId:string,goalId?:string) {
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,taskId);
      const workspace=await readWorkspace(db,taskId);
      const goal=!goalId||workspace.goal?.id===goalId?workspace.goal:workspace.goals.find(candidate=>candidate.id===goalId);
      if(!goal) throw new ApiError(404,'GOAL_NOT_FOUND','目标不存在');
      const report=deriveDeliveryReport(await this.loadDeliveryData(db,task,workspace,goal));
      return goalId?{...report,...deliveryHistory(workspace,goal)}:report;
    });
  }
  async startDeliverySession(taskId:string,input:StartDeliverySession) {
    return this.editDelivery(taskId,(workspace,data)=>claimDeliverySession(workspace,data,input));
  }
  async recordDeliveryObservation(taskId:string,sessionId:string,input:RecordDeliveryObservation) {
    return this.editDelivery(taskId,(workspace,data)=>saveDeliveryObservation(workspace,data,sessionId,input));
  }
  async recordDeliveryReview(taskId:string,sessionId:string,input:RecordDeliveryReview) {
    return this.editDelivery(taskId,(workspace,data)=>saveDeliveryReview(workspace,data,sessionId,input));
  }
  private async editDelivery<T>(taskId:string,edit:(workspace:Workspace,data:DeliveryData)=>T):Promise<T> {
    return this.workspaceEdit(taskId,async(workspace,task,db)=>{
      if(!workspace.goal) throw new ApiError(404,'GOAL_NOT_FOUND','目标不存在');
      return edit(workspace,await this.loadDeliveryData(db,task,workspace,workspace.goal));
    });
  }
  async workspaceEdit<T>(taskId:string,edit:(w:Workspace,task:Task,db:Db)=>Promise<T>):Promise<T>{return this.db.transaction(async db=>{const task=await this.lockedTask(db,taskId);const w=await readWorkspace(db,taskId);const result=await edit(w,task,db);await writeWorkspace(db,taskId,w);return result;});}
  async updateGoal(taskId:string,input:Record<string,any>){return this.workspaceEdit(taskId,async(w,task,db)=>{
    const evidence=await this.loadGoalEvidence(db,task,w);
    const {runs,captured,records}=evidence,run=runs.find(candidate=>candidate.id===input.parentRunId);
    if(!run)throw new ApiError(404,'RUN_NOT_FOUND','Parent run does not exist');
    const updatesScope=['requirement','plan','constraints','acceptance','continuedFromGoalId'].some(key=>input[key]!==undefined);
    const replay=input.status==='completed'&&!updatesScope&&w.goal?.status==='completed'&&w.events.some(entry=>
      entry.type==='goal.updated'&&entry.goalId===w.goal?.id&&entry.runId===run.id&&object(entry.data)&&entry.data.status==='completed');
    assertRunAuthority(w,run,replay);
    const goal=w.goal!;
    const reviewOnly=!!run.deliveryReview||(w.deliverySessions??[]).some(session=>session.ownerRunId===run.id&&session.requestKey.startsWith('user-review:'));
    if(reviewOnly&&(updatesScope||
      input.status!==undefined&&!['waiting_user','completed','deliverable'].includes(input.status)))
      throw new ApiError(409,'DELIVERY_REVIEW_ONLY','本轮仅审阅已有成果，不能修改目标、计划、约束或验收标准');
    if(input.requirement!==undefined && input.requirement!==goal.requirement)
      throw new ApiError(409,'GOAL_REQUIREMENT_IMMUTABLE','目标原始用户要求不可改写');
    const completing=input.status==='completed'||input.status==='deliverable';
    const assets=completing&&(goal.acceptance||input.acceptance!==undefined)?await this.assetsFor(db,task.id):[];
    const current=completing&&(input.plan!==undefined||input.acceptance!==undefined)
      ?this.deliveryData(task,w,{...goal},evidence,assets):undefined;
    applyAcceptance(w,task,runs,run,input.acceptance,input.continuedFromGoalId);
    if(input.plan!==undefined) {
      const plan=normalizeGoalPlan(input.plan,task.graph,runs,goal.id);
      this.recordPlannedImages(w,task,run,task.graph.nodes.filter(node=>isImageNode(node)&&plan.some(step=>step.nodeIds.includes(node.id))).map(node=>node.id));
      // Planning text cannot remove the ledger of executions already admitted.
      const previous=normalizeGoalPlan(goal.plan);
      const linked=previous.filter(step=>step.runIds.length && !plan.some(next=>next.id===step.id));
      goal.plan=[...plan.map(step=>{const old=previous.find(item=>item.id===step.id);return {...step,runIds:[...new Set([...(old?.runIds??[]),...step.runIds])]};}),...linked];
    }
    const projected=projectGoal(goal,task,runs,captured,records);
    if(completing) {
      if(run.operation==='delegate') throw new ApiError(409,'GOAL_AUTHORITY_REQUIRED','专家不能直接完成主目标');
      if(runs.some(candidate=>candidate.goalId===goal.id&&candidate.status==='unknown'))
        throw new ApiError(409,'GOAL_NOT_READY','目标仍有运行结果尚未核实，请先查看当前活动');
      if(runs.some(candidate=>candidate.goalId===goal.id&&candidate.id!==run.id&&['queued','running'].includes(candidate.status)))
        throw new ApiError(409,'GOAL_NOT_READY','目标仍有对话、结果跟进或执行正在排队；请先结束本轮，等待后续处理完成');
      const data=this.deliveryData(task,w,goal,evidence,assets);
      if(goal.acceptance||data.imageRequired) {
        if((run.status!=='running'&&!(replay&&run.status==='succeeded'))||!['chat','resume'].includes(run.operation))
          throw new ApiError(409,'DELIVERY_NOT_READY','当前交付尚未通过 API 验收，请读取交付检查报告');
        const requested=deriveDeliveryReport(data);
        if(requested.status!=='ready'&&current) {
          const saved=deriveDeliveryReport(current);
          if(saved.status==='ready'&&saved.scopeHash!==requested.scopeHash) {
            assertGoalComplete(projectGoal(current.goal,task,runs,captured,records),runs,w.agentTasks);
            const details:DeliveryScopeChangedDetails={submission:'not_sent',currentStatus:saved.status,requestedStatus:requested.status,
              currentScopeHash:saved.scopeHash,requestedScopeHash:requested.scopeHash,
              changedFields:(['plan','acceptance'] as const).filter(field=>!isDeepStrictEqual(current.goal[field],goal[field])),
              nextAction:'retry_status_only_or_review_changed_scope'};
            throw new ApiError(409,'DELIVERY_SCOPE_CHANGED','本次请求改变了已审阅的交付范围。请仅提交完成状态，或先检查变更后的范围。',details);
          }
        }
        assertGoalComplete(projected,runs,w.agentTasks);
        if(requested.status!=='ready')
          throw new ApiError(409,'DELIVERY_NOT_READY','当前交付尚未通过 API 验收，请读取交付检查报告');
      } else assertGoalComplete(projected,runs,w.agentTasks);
    }
    if(replay)return projected;
    for(const key of ['status','constraints'] as const)if(input[key]!==undefined)(goal as any)[key]=input[key];
    goal.updatedAt=now();event(w,taskId,'goal.updated',goal,{goalId:goal.id,runId:run.id});
    return {...goal,plan:projected.plan};
  });}
  async askQuestion(taskId:string,input:{id:string;parentRunId:string;text:string;options:string[];nodeIds:string[]}) {
    return this.workspaceEdit(taskId,async(w,task,db)=>{
      const row=await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[input.parentRunId,taskId]);
      if(!row)throw new ApiError(404,'RUN_NOT_FOUND','Parent run does not exist');
      const run:Run=JSON.parse(row.body);
      const old=w.goal&&w.goal.id===run.goalId?w.goal.questions?.find(question=>question.id===input.id):undefined;
      if(old) {
        if(old.text!==input.text||!isDeepStrictEqual(old.options,input.options)||!isDeepStrictEqual(old.nodeIds,input.nodeIds))
          throw new ApiError(409,'IDEMPOTENCY_CONFLICT','问题编号已用于其他内容');
        return old;
      }
      assertRunAuthority(w,run);
      if(w.goal!.questions?.some(question=>question.status==='open'))throw new ApiError(409,'QUESTION_PENDING','请先等待当前问题的答复');
      if(input.nodeIds.some(id=>!task.graph.nodes.some(node=>node.id===id)))throw new ApiError(400,'NODE_NOT_FOUND','问题引用了不存在的节点');
      const question:GoalQuestion={id:input.id,text:input.text,options:input.options,nodeIds:input.nodeIds,status:'open',createdAt:now()};
      (w.goal!.questions??=[]).push(question);w.goal!.status='waiting_user';w.goal!.updatedAt=now();
      event(w,taskId,'question.asked',question,{goalId:w.goal!.id,runId:run.id});return question;
    });
  }
  async delegate(taskId:string,input:Record<string,any>){return this.workspaceEdit(taskId,async(w,task,db)=>{
    const fingerprint=JSON.stringify(input);const previous=w.agentTasks.find(a=>a.requestId===input.requestId);
    if(previous){if(previous.fingerprint!==fingerprint)throw new ApiError(409,'IDEMPOTENCY_CONFLICT','requestId payload changed');const row=await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[previous.runId]);return{agentTask:previous,run:JSON.parse(row!.body)};}
    const row=await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[input.parentRunId,taskId]);if(!row)throw new ApiError(404,'RUN_NOT_FOUND','Parent run does not exist');const parent:Run=JSON.parse(row.body);assertRunAuthority(w,parent);
    const dependsOn:string[]=input.dependsOn??[];if(dependsOn.some(id=>!w.agentTasks.some(a=>a.id===id&&a.goalId===parent.goalId)))throw new ApiError(400,'INVALID_DEPENDENCY','Dependency does not belong to this goal');
    if(dependsOn.some(id=>['failed','cancelled','needs_adjustment'].includes(w.agentTasks.find(a=>a.id===id)?.status??'')))throw new ApiError(409,'DEPENDENCY_FAILED','依赖已失败或取消，请先处理依赖');
    if(w.agentTasks.filter(a=>a.goalId===parent.goalId).length>=32)throw new ApiError(409,'DELEGATION_LIMIT','目标最多委派32个子任务');
    const ready=dependsOn.every(id=>w.agentTasks.find(a=>a.id===id)?.status==='succeeded');const id=uuid();const run:Run={id:uuid(),taskId,operation:'delegate',status:'queued',message:input.instructions,parentRunId:parent.id,goalId:parent.goalId,agentTaskId:id,inputRevision:task.revision,createdAt:now(),updatedAt:now()};
    const agentTask={id,taskId,goalId:parent.goalId!,parentRunId:parent.id,runId:run.id,requestId:input.requestId,role:input.role,title:input.title,instructions:input.instructions,context:input.context,dependsOn,inputRefs:input.inputRefs??[],status:ready?'queued':'waiting_dependencies',createdAt:now(),updatedAt:now(),fingerprint};w.agentTasks.push(agentTask);
    // Waiting dependencies remain durable but are not admitted to the run queue.
    await this.persistRun(db,run,{run,task,assets:await this.assetsFor(db,taskId)});
    if(!ready)await db.exec(`INSERT INTO ${db.table('media_workflow_run_requests')}(task_id,request_id,run_id,fingerprint,created_at) VALUES(?,?,?,?,?)`,[taskId,'delegate-wait:'+id,run.id,JSON.stringify(run),now()]);
    event(w,taskId,'agent_task.created',agentTask,{goalId:run.goalId,agentTaskId:id,runId:run.id});return{agentTask,run};
  });}
  async agentResult(taskId:string,id:string,input:Record<string,any>){return this.workspaceEdit(taskId,async(w,_task,db)=>{validateAssetValues(input.artifactRefs??[],await this.assetsFor(db,taskId));const a=w.agentTasks.find(a=>a.id===id);if(!a||a.runId!==input.runId)throw new ApiError(404,'AGENT_TASK_NOT_FOUND','Agent task/run mismatch');const row=await db.one(`SELECT status FROM ${db.table('media_workflow_runs')} WHERE id=?`,[input.runId]);if(!row||row.status!=='running'||a.status==='cancelled')throw new ApiError(409,'RUN_FINISHED','Run is not active');a.resultSteeringRevision=input.steeringRevision??a.startedSteeringRevision??0;if(!Number.isSafeInteger(a.resultSteeringRevision)||a.resultSteeringRevision!<0||a.resultSteeringRevision!>(a.steering?.length??0))throw new ApiError(400,'INVALID_RESULT','Invalid steering revision');a.summary=input.summary;a.artifactRefs=input.artifactRefs??[];a.proposal=input.proposal;a.unresolved=input.unresolved;a.updatedAt=now();event(w,taskId,'agent_task.result',input,{agentTaskId:id,goalId:a.goalId,runId:a.runId});return a;});}
  async controlAgentTask(taskId:string,id:string,action:string,message?:string,writerId?:string){
    if(action==='cancel')return this.db.transaction(async db=>{
      await this.lockedTask(db,taskId);await this.assertAgentWriter(db,taskId,writerId);
      const w=await readWorkspace(db,taskId),agentTask=w.agentTasks.find(a=>a.id===id);
      if(!agentTask)throw new ApiError(404,'AGENT_TASK_NOT_FOUND','Agent task does not exist');
      const run=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND id=?`,[taskId,agentTask.runId]));
      if(!run)throw new ApiError(404,'RUN_NOT_FOUND','Run does not exist');
      if(agentTask.status!=='cancelled'){
        agentTask.status='cancelled';agentTask.updatedAt=now();
        event(w,taskId,'agent_task.cancel',{}, {agentTaskId:id,runId:run.id,goalId:run.goalId});
      }
      await this.cancelOwnedRuns(db,run,w);
      return {agentTask,run};
    });
    const result=await this.workspaceEdit(taskId,async(w,task,db)=>{
      await this.assertAgentWriter(db,taskId,writerId);
      const a=w.agentTasks.find(a=>a.id===id);if(!a)throw new ApiError(404,'AGENT_TASK_NOT_FOUND','Agent task does not exist');
      if(!w.goal||w.goal.id!==a.goalId||['stopped','completed'].includes(w.goal.status))throw new ApiError(409,'GOAL_STOPPED','请先发送新消息开启目标');
      a.steering=[...(a.steering??[]),message!];
      const row=await db.one(`SELECT body,status FROM ${db.table('media_workflow_runs')} WHERE id=?`,[a.runId]);
      if(row&&!['queued','running'].includes(row.status)){
        a.attempts=[...(a.attempts??[]),{runId:a.runId,status:a.status,summary:a.summary,artifactRefs:a.artifactRefs}];
        const run:Run={id:uuid(),taskId,operation:'delegate',status:'queued',message:a.instructions,parentRunId:a.parentRunId,goalId:a.goalId,agentTaskId:a.id,inputRevision:task.revision,createdAt:now(),updatedAt:now()};
        a.runId=run.id;a.status='queued';delete a.summary;delete a.artifactRefs;delete a.proposal;delete a.unresolved;w.goal.status='active';w.goal.resumeCount=0;
        await this.persistRun(db,run,{run,task,assets:await this.assetsFor(db,taskId)});
      }
      a.updatedAt=now();event(w,taskId,'agent_task.'+action,{message},{agentTaskId:id,runId:a.runId,goalId:a.goalId});return a;
    });
    return{agentTask:result,run:await this.getRun(result.runId)};
  }
  async stopGoal(taskId:string,expectedGoalId?:string){return this.workspaceEdit(taskId,async(w,_task,db)=>{
    const goal=w.goal;
    if(expectedGoalId&&goal?.id!==expectedGoalId)throw new ApiError(409,'ACTIVITY_CONFLICT','当前任务已变化，停止操作未应用，请重新读取任务状态');
    if(goal&&w.activityClosures?.[goal.id]?.goal.status==='completed')return {goal,runs:[] as Run[]};
    if(goal){goal.status='stopped';goal.updatedAt=now();for(const a of w.agentTasks)if(a.goalId===goal.id&&['queued','running','waiting_dependencies'].includes(a.status))a.status='cancelled';event(w,taskId,'goal.stopped',{}, {goalId:goal.id});}
    const rows=await db.many(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE task_id=?`,[taskId]);const runs:Run[]=rows.map(row=>JSON.parse(row.body));
    for(const run of runs)if(goal&&run.goalId===goal.id&&['queued','running','unknown'].includes(run.status)){
      run.cancelRequestedAt??=now();run.updatedAt=now();if(run.status==='queued')run.status='interrupted';
      closeDeliveryOwner(w,run);
      await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET status=?,body=? WHERE id=?`,[run.status,JSON.stringify(run),run.id]);await projectRun(db,run);await recordRunEvent(db,run,'goal_stopped',run.updatedAt);event(w,taskId,'run.'+run.status,{cancelRequested:true},{runId:run.id,goalId:goal.id,agentTaskId:run.agentTaskId});
    }
    await this.closeActivityGoal(db,_task,w);
    return{goal,runs};
  });}
  async saveEntry(taskId:string,input:Record<string,any>,writerId?:string){return this.workspaceEdit(taskId,async(w,_task,db)=>{
    await this.assertAgentWriter(db,taskId,writerId);
    validateWorkspaceReferences(input.refs??[],await this.assetsFor(db,taskId),taskId);const old=w.entries.find(e=>e.id===input.id);const entry={id:input.id??uuid(),taskId,kind:input.kind,title:input.title,content:input.content,refs:input.refs??[],status:input.status??'active',createdAt:old?.createdAt??now(),updatedAt:now()};if(old)Object.assign(old,entry);else w.entries.push(entry);event(w,taskId,'workspace.entry',entry);return entry;});}
  private recordPlannedImages(workspace:Workspace,task:Task,run:Run,nodeIds:string[]) {
    if(nodeIds.length && !workspace.events.some(item=>item.goalId===run.goalId&&item.type==='goal.image_work_declared'))
      event(workspace,task.id,'goal.image_work_declared',{nodeIds},{goalId:run.goalId,runId:run.id});
  }
  async command(taskId:string,input:Record<string,any>,actor?:CanvasActor){
    return this.workspaceEdit(taskId,async(w,task,db)=>{
      const fingerprint=JSON.stringify(input);
      const previous=Object.hasOwn(w.commands,input.commandId)?w.commands[input.commandId]:undefined;
      if(previous) {
        if(previous.fingerprint!==fingerprint) throw new ApiError(409,'IDEMPOTENCY_CONFLICT','commandId payload changed');
        return previous.result;
      }
      let run:Run|undefined;
      if(input.parentRunId) {
        const row=await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[input.parentRunId,taskId]);
        if(!row) throw new ApiError(404,'RUN_NOT_FOUND','Parent run does not exist');
        run=JSON.parse(row.body) as Run;
        assertRunAuthority(w,run);
      }
      await checkRevision(db,task,input.expectedRevision);
      const next=applyOperations(task,input.operations);
      validateMaterialRefs(next.graph,await this.assetsFor(db,taskId));
      await this.persistTask(db,taskId,task.revision,next,'command',w,{kind:run?'assistant':actor?.kind??'human',...(run?{runId:run.id}:{})},input.commandId);
      const stale=next.graph.nodes.filter(node=>nodeResultIsStale(task.graph,next.graph,node.id));
      if(run) this.recordPlannedImages(w,task,run,stale.filter(isImageNode).map(node=>node.id));
      const changes={staleNodeIds:stale.map(node=>node.id),executionValidation:'not_checked',runSubmitted:false,
        nodeIds:[...new Set((input.operations as any[]).map(operation=>operation.id??operation.node?.id).filter(Boolean))],operations:input.operations};
      event(w,taskId,'command.applied',changes,{commandId:input.commandId});
      const result={task:next,commandId:input.commandId,changes,semanticRevision:w.semanticRevision,layoutRevision:w.layoutRevision};
      const conversation=await db.one(`SELECT MAX(sequence) AS sequence FROM ${db.table('media_workflow_conversation_events')} WHERE task_id=?`,[taskId]);
      w.commands[input.commandId]={fingerprint,result,afterConversationSequence:Number(conversation?.sequence??0)};
      return result;
    });
  }
  private async collaborationTransition(db:Db,run:Run,reason?:string){
    await this.lockedTask(db,run.taskId);const w=await readWorkspace(db,run.taskId);const a=run.operation==='delegate'?w.agentTasks.find(a=>a.id===run.agentTaskId&&a.runId===run.id):undefined;
    closeDeliveryOwner(w,run);
    if(a&&run.status==='running')a.startedSteeringRevision=a.steering?.length??0;
    if(a&&a.status!=='cancelled'){a.status=run.status==='running'?'running':run.status==='succeeded'?'succeeded':run.status==='interrupted'?'cancelled':'failed';a.updatedAt=now();}
    const e=event(w,run.taskId,'run.'+run.status,{status:run.status,error:run.error},{runId:run.id,goalId:run.goalId,agentTaskId:run.agentTaskId});
    if(this.models&&!run.modelSnapshot&&run.status!=='running'&&run.status!=='queued'){
      await writeWorkspace(db,run.taskId,w);return;
    }
    if(run.status!=='running'&&run.status!=='queued'&&active(w.goal)&&run.goalId===w.goal?.id){
      const task=await this.lockedTask(db,run.taskId);
      if(w.goal!.status==='waiting_run') {
        const pending=await db.one(`SELECT id FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND status IN ('queued','running') AND operation IN ('execute','delegate') AND json_extract(body,'$.goalId')=? LIMIT 1`,[task.id,run.goalId]);
        if(!pending)w.goal!.status='working';
      }
      if(a&&a.status!=='cancelled'&&!run.cancelRequestedAt&&run.status==='succeeded'&&(a.steering?.length??0)>(a.resultSteeringRevision??0)){
        a.attempts=[...(a.attempts??[]),{runId:a.runId,status:a.status,summary:a.summary,artifactRefs:a.artifactRefs}];
        const followup:Run={id:uuid(),taskId:task.id,operation:'delegate',status:'queued',message:a.instructions,parentRunId:a.parentRunId,goalId:a.goalId,agentTaskId:a.id,inputRevision:task.revision,createdAt:now(),updatedAt:now()};
        a.runId=followup.id;a.status='queued';delete a.summary;delete a.artifactRefs;delete a.proposal;delete a.unresolved;delete a.resultSteeringRevision;
        await this.persistRun(db,followup,{run:followup,task,assets:await this.assetsFor(db,task.id)});event(w,task.id,'agent_task.steering_pending',{}, {agentTaskId:a.id,runId:followup.id,goalId:a.goalId});
      }
      for(const pending of w.agentTasks.filter(a=>a.goalId===run.goalId&&a.status==='waiting_dependencies')){
        if(pending.dependsOn.some(id=>['failed','cancelled','needs_adjustment'].includes(w.agentTasks.find(a=>a.id===id)?.status??''))){pending.status='failed';const failedRow=await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[pending.runId]);if(failedRow){const failed:Run={...JSON.parse(failedRow.body),status:'interrupted',error:'Dependency failed',updatedAt:now()};await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET status=?,body=? WHERE id=?`,[failed.status,JSON.stringify(failed),failed.id]);await projectRun(db,failed);await recordRunEvent(db,failed,'dependency_failed',now());}event(w,task.id,'agent_task.dependency_failed',{}, {agentTaskId:pending.id,goalId:pending.goalId});continue;}
        if(pending.dependsOn.every(id=>w.agentTasks.find(a=>a.id===id)?.status==='succeeded')){const saved=await db.one(`SELECT fingerprint FROM ${db.table('media_workflow_run_requests')} WHERE task_id=? AND request_id=?`,[task.id,'delegate-wait:'+pending.id]);const child:Run=JSON.parse(saved!.fingerprint);pending.status='queued';await db.exec(`DELETE FROM ${db.table('media_workflow_run_requests')} WHERE task_id=? AND request_id=?`,[task.id,'delegate-wait:'+pending.id]);}
      }
      const linkedTask=run.agentTaskId?w.agentTasks.find(item=>item.id===run.agentTaskId):undefined;
      const revokedChild=run.operation==='execute'&&linkedTask&&(linkedTask.status==='cancelled'||linkedTask.runId!==run.parentRunId);
      const cancelledCompletion=revokedChild||reason==='cancelled_late_completion'||(run.status==='succeeded'&&(!!run.cancelRequestedAt||linkedTask?.status==='cancelled'));
      const interruptedResume=run.operation==='resume'&&reason==='startup_recovery'&&!run.cancelRequestedAt;
      // Once a resume admitted a child, that child's outcome owns the next coordinator turn.
      const admittedChild=interruptedResume&&await db.one(`SELECT id FROM ${db.table('media_workflow_runs')}
        WHERE task_id=? AND operation IN ('execute','delegate') AND json_extract(body,'$.parentRunId')=? LIMIT 1`,[task.id,run.id]);
      if(!cancelledCompletion&&(run.operation==='delegate'||(run.operation==='execute'&&run.parentRunId)||(interruptedResume&&!admittedChild))){
        const queued=await db.many(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND operation='resume' AND status='queued'`,[task.id]);const existing=queued.map(row=>JSON.parse(row.body) as Run).find(r=>r.goalId===run.goalId);
        if(existing){existing.resumeEventIds=[...new Set([...(existing.resumeEventIds??[]),...(run.resumeEventIds??[]),e.id])];await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET body=? WHERE id=?`,[JSON.stringify(existing),existing.id]);}
        else if(w.goal!.resumeCount<8){const resume:Run={id:uuid(),taskId:task.id,operation:'resume',status:'queued',goalId:run.goalId,parentRunId:run.id,resumeEventIds:[...new Set([...(run.resumeEventIds??[]),e.id])],message:'检查关联任务的最新结果；未知状态须先核实，禁止自动重复收费提交。',inputRevision:task.revision,createdAt:now(),updatedAt:now()};await this.persistRun(db,resume,{run:resume,task,assets:await this.assetsFor(db,task.id)});w.goal!.resumeCount++;}
        else{w.goal!.status='waiting_user';event(w,task.id,'resume.limit_reached',{limit:8},{goalId:run.goalId});}
      }
    }
    await this.closeActivityGoal(db,await this.lockedTask(db,run.taskId),w);
    await writeWorkspace(db,run.taskId,w);
  }
  private async closeActivityGoal(db:Db,task:Task,w:Workspace):Promise<boolean> {
    const goal=w.goal;
    if(!goal||goal.status==='waiting_user'||w.activityClosures?.[goal.id])return false;
    const data=await this.loadDeliveryData(db,task,w,goal);
    const own=data.runs.filter(r=>r.goalId===goal.id);
    if(!own.length||(goal.status!=='stopped'&&own.some(r=>['queued','running'].includes(r.status))))return false;
    const report=deriveDeliveryReport(data);
    const projected=projectGoal(goal,task,data.runs,data.captured,data.records);
    if(goal.status!=='stopped') {
      if(own.some(r=>r.status==='unknown'))return false;
      const requiresDelivery=!!(goal.acceptance||data.imageRequired);
      if(requiresDelivery?report.status!=='ready':!['completed','deliverable'].includes(goal.status))return false;
      if(!requiresDelivery&&!successfulFinalReply(goal,data.runs)) {
        goal.status='working';goal.updatedAt=now();return true;
      }
      try{assertGoalComplete(projected,data.runs,w.agentTasks);}
      catch(error){if(error instanceof ApiError&&error.code==='GOAL_NOT_READY')return false;throw error;}
      goal.status='completed';goal.updatedAt=now();
    }
    const closedAt=now();w.activityClosures??={};
    w.activityClosures[goal.id]=structuredClone({closedAt,goal,graph:task.graph,delivery:report,projectedPlan:projected.plan});
    event(w,task.id,'goal.closed',{status:goal.status,closedAt,scopeHash:report.scopeHash},{goalId:goal.id});
    return true;
  }
  async probe() { await this.db.one('SELECT 1 AS ready'); }
  private activeTaskIds(db:Db=this.db) { return `SELECT id FROM ${db.table('media_workflow_tasks')} WHERE deleted_at IS NULL`; }

  private async lockedTask(db: Db, id: string) {
    await db.exec(`UPDATE ${db.table('media_workflow_tasks')} SET revision=revision WHERE id=?`,[id]);
    return this.readTask(db,id);
  }
  private async assetsFor(db: Db, taskId: string): Promise<Asset[]> {
    return (await db.many(`SELECT body FROM ${db.table('media_workflow_assets')} WHERE task_id=? AND task_id IN (${this.activeTaskIds(db)})`,[taskId])).map(row=>JSON.parse(row.body) as Asset);
  }
  private async persistTask(db: Db, id: string, expectedRevision: number, next: Task, reason: string, owningWorkspace?:Workspace,actor:CanvasActor={kind:'human'},commandId?:string,selectionBefore?:Record<string,AssetRef>) {
    if (next.id!==id || next.revision!==expectedRevision+1) throw new ApiError(409,'REVISION_CONFLICT','Task updates must advance exactly one revision');
    const previous=await this.lockedTask(db,id);
    const workspace=owningWorkspace??await readWorkspace(db,id);versions(workspace,previous,next);
    if(!selectionBefore&&Object.keys(next.imageSelections??{}).some(id=>!previous.imageSelections?.[id]))selectionBefore=Object.fromEntries((await readCanvas(db,previous)).images.map(view=>[view.id,{assetId:view.current.assetId,...(view.current.assetVersion!==undefined?{version:view.current.assetVersion}:{})}]));
    recordCanvasChanges(workspace,previous,next,reason,actor,commandId,selectionBefore);
    event(workspace,id,reason==='chat'?'user.message':'task.updated',{revision:next.revision});
    if(!owningWorkspace)await writeWorkspace(db,id,workspace);
    const changed=await db.exec(`UPDATE ${db.table('media_workflow_tasks')} SET revision=?,body=? WHERE id=? AND revision=?`,[next.revision,JSON.stringify(next),id,expectedRevision]);
    if (changed!==1) throw new ApiError(409,'REVISION_CONFLICT','Task revision changed');
    await projectTask(db,next,reason,now());
  }
  private async persistAsset(db: Db, asset: Asset) {
    await db.exec(`INSERT INTO ${db.table('media_workflow_assets')}(id,task_id,body) VALUES(?,?,?)`,[asset.id,asset.taskId,JSON.stringify(asset)]);
    await projectAsset(db,asset);
    const w=await readWorkspace(db,asset.taskId);event(w,asset.taskId,'asset.registered',{assetId:asset.id,version:asset.version,kind:asset.kind});await writeWorkspace(db,asset.taskId,w);
  }
  private async selectedAncestorOutputs(db:Db,task:Task,run:Run):Promise<ExecuteRequest['reuseOutputs']>{
    if(run.operation!=='execute'||!task.imageSelections||!run.nodeId||run.scope==='all')return;
    const forced=new Set(executionNodeIds(run,task.graph));
    const state=await readCanvas(db,task);
    const selected=new Set(state.images.filter(view=>task.imageSelections?.[view.id]).map(view=>view.nodeId));
    const pinned=pinnedAncestors(task,[...forced],state.effective,state,selected);
    if(Object.keys(pinned).length)return pinned;
  }
  private async persistRun(db: Db, run: Run, snapshot: ExecuteRequest,modelSourceRunId?:string,expectedModelToken?:string) {
    if (run.taskId!==snapshot.task.id) throw new ApiError(400,'INVALID_RUN','Run does not belong to this task');
    // Automatic children and explicit failed-item retries keep the original
    // admitting run's language. Never consult a later request or UI setting.
    const languageOwnerId=run.canvasAction?.retryOf??run.parentRunId;
    if(languageOwnerId) {
      const parent=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[languageOwnerId,run.taskId]));
      if(parent?.locale)run.locale=parent.locale;
    }
    if(executionOperation(run.operation)&&await this.unconfirmedDispatch(db,run.taskId))
      throw new ApiError(409,'EXECUTION_UNCONFIRMED',dispatchPending);
    if(run.operation==='execute'){
      snapshot.reuseOutputs??=await this.selectedAncestorOutputs(db,snapshot.task,run);
      run.imageNodeIds=executionImageNodeIds(snapshot.task.graph,run,snapshot.reuseOutputs);
    }
    if(executionOperation(run.operation)&&await hasUnresolvedCanvasEdit(db,snapshot,false))
      throw new ApiError(409,'EDIT_UNRESOLVED',unresolvedEditMessage);
    if(this.models){
      const sourceId=run.canvasAction?.retryOf??modelSourceRunId??(
        ['delegate','resume'].includes(run.operation)||snapshot.admission?.source==='agent'?run.parentRunId:undefined);
      const source=sourceId?parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[sourceId,run.taskId])):undefined;
      if(sourceId&&!source)throw new ApiError(409,'MODEL_SNAPSHOT_REQUIRED','原运行的模型选择不可用');
      run.modelSnapshot=await this.models.capture(db,run,snapshot,source,expectedModelToken);
    }
    await db.exec(`INSERT INTO ${db.table('media_workflow_runs')}(id,task_id,status,body,input_snapshot) VALUES(?,?,?,?,?)`,[run.id,run.taskId,run.status,JSON.stringify(run),JSON.stringify(snapshot)]);
    await projectRun(db,run);await recordRunEvent(db,run,'created',now());
  }
  private async transitionRun(db: Db, id: string, from: Run['status'], to: Run['status'], reason: string, error?: string,failure?:ExecutionFailure): Promise<boolean> {
    const owner=await db.one(`SELECT task_id FROM ${db.table('media_workflow_runs')} WHERE id=?`,[id]);
    if(!owner)return false;await this.lockedTask(db,owner.task_id);
    const locked=await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET status=status WHERE id=? AND status=?`,[id,from]);
    if (locked!==1) return false;
    const current=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[id]));
    if (!current) return false;
    if(current.operation==='delegate'&&to==='succeeded'){const w=await readWorkspace(db,current.taskId);const task=w.agentTasks.find(a=>a.id===current.agentTaskId&&a.runId===id);if(current.cancelRequestedAt||task?.status==='cancelled'){to='interrupted';reason='cancelled_late_completion';error='专家已取消，迟到成功响应不会恢复工作';}else if(!task?.summary){to='failed';error='专家未登记结果，不能标记完成';}}
    const run: Run={...current,status:to,updatedAt:now()};
    if(failure&&['failed','unknown'].includes(to))run.failure=failure;else if(to==='succeeded')delete run.failure;
    if(error)run.error=error;else delete run.error;
    await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET status=?,body=? WHERE id=?`,[to,JSON.stringify(run),id]);
    await projectRun(db,run);await recordRunEvent(db,run,reason,run.updatedAt);
    await this.collaborationTransition(db,run,reason);
    return true;
  }

  async interruptOrphans() {
    await this.db.transaction(async db=>{
      for(const row of await db.many(`SELECT body FROM ${db.table('media_workflow_model_checks')} WHERE status='running'`)){
        const check:ModelCheck={...JSON.parse(row.body),status:'unknown',code:'MODEL_CHECK_UNCONFIRMED',updatedAt:now()};
        await db.exec(`UPDATE ${db.table('media_workflow_model_checks')} SET status='unknown',body=? WHERE id=?`,[JSON.stringify(check),check.id]);
      }
      const runsTable=db.table('media_workflow_runs'),eventsTable=db.table('media_workflow_run_events');
      // Old internal canvas edits persisted parentRunId without goalId. Recover only
      // the live authority; the originally admitted graph and inputs remain immutable.
      const unlinked=await db.many(`SELECT r.body, p.body AS parent FROM ${runsTable} r
        JOIN ${runsTable} p ON p.id=json_extract(r.body,'$.parentRunId') AND r.task_id=p.task_id
        WHERE r.task_id IN (${this.activeTaskIds(db)}) AND r.status IN ('running','queued','unknown','interrupted')
          AND json_extract(r.body,'$.canvasAction.kind')='edit' AND json_extract(r.body,'$.goalId') IS NULL
          AND json_extract(p.body,'$.goalId') IS NOT NULL`);
      for(const row of unlinked){
        const child:Run=JSON.parse(row.body),parent:Run=JSON.parse(row.parent);
        child.goalId=parent.goalId;child.agentTaskId=parent.agentTaskId;
        await db.exec(`UPDATE ${runsTable} SET body=? WHERE id=?`,[JSON.stringify(child),child.id]);
      }
      const rows=await db.many(`SELECT id,status,operation FROM ${runsTable} r WHERE task_id IN (${this.activeTaskIds(db)})
        AND (status='running' OR (status='interrupted' AND operation NOT IN ('chat','resume','delegate')
          AND (SELECT reason FROM ${eventsTable} e WHERE e.run_id=r.id ORDER BY e.sequence DESC LIMIT 1)='startup_recovery')) ORDER BY id`);
      for(const row of rows){
        if(executionOperation(row.operation))await this.transitionRun(db,row.id,row.status,'unknown','dispatch_unconfirmed',dispatchPending);
        else await this.transitionRun(db,row.id,'running','interrupted','startup_recovery');
      }
      const queued=await db.many(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE status='queued' ORDER BY id`);
      for(const row of queued){const run:Run=JSON.parse(row.body);await this.lockedTask(db,run.taskId);const w=await readWorkspace(db,run.taskId);const a=run.operation==='delegate'?w.agentTasks.find(a=>a.id===run.agentTaskId):undefined;
        if(run.cancelRequestedAt||(run.goalId&&(!active(w.goal)||w.goal?.id!==run.goalId))||(run.operation==='delegate'&&(!a||a.runId!==run.id||!['queued','waiting_dependencies'].includes(a.status))))await this.transitionRun(db,run.id,'queued','interrupted','startup_invalid_queue');
      }
    });
  }
  async listTasks(): Promise<Task[]> {
    return (await this.db.many(`SELECT body FROM ${this.db.table('media_workflow_tasks')} WHERE deleted_at IS NULL ORDER BY created_at DESC,id`)).map(row=>JSON.parse(row.body));
  }
  async getTask(id: string): Promise<Task | undefined> { return parse<Task>(await this.db.one(`SELECT body FROM ${this.db.table('media_workflow_tasks')} WHERE id=? AND deleted_at IS NULL`,[id])); }
  async deleteTask(id:string):Promise<void> {
    await this.db.transaction(async db=>{
      await this.lockedTask(db,id);
      const active=await db.one(`SELECT id FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND status IN ('queued','running') LIMIT 1`,[id]);
      if(active)throw new ApiError(409,'TASK_HAS_ACTIVE_RUNS','任务仍有排队或运行中的操作，请先停止并等待运行结束后再删除。');
      const unresolved=await db.one(`SELECT id FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND status='unknown' LIMIT 1`,[id]);
      const nodePending=await db.one(`SELECT id FROM ${db.table('media_workflow_node_runs')} WHERE task_id=? AND status IN ('running','unknown') LIMIT 1`,[id]);
      if(unresolved||nodePending)throw new ApiError(409,'TASK_HAS_UNRESOLVED_RUNS','任务有结果尚未确认的运行，请先核实运行状态后再删除');
      // Admission paths lock the same task row, so deletion and new work cannot both commit.
      await db.exec(`UPDATE ${db.table('media_workflow_tasks')} SET deleted_at=? WHERE id=?`,[now(),id]);
    });
  }
  async createTask(task: Task) {
    return this.db.transaction(async db=>{
      const existing=await db.one(`SELECT body,deleted_at FROM ${db.table('media_workflow_tasks')} WHERE id=?`,[task.id]);
      if(existing){
        const saved=JSON.parse(existing.body) as Task;
        if(existing.deleted_at||!task.creationSignature||saved.creationSignature!==task.creationSignature)
          throw new ApiError(409,'IDEMPOTENCY_CONFLICT','项目创建请求已使用，请核对原项目后继续。');
        return saved;
      }
      await db.exec(`INSERT INTO ${db.table('media_workflow_tasks')}(id,revision,body) VALUES(?,?,?)`,[task.id,task.revision,JSON.stringify(task)]);
      await projectTask(db,task,'created',now());
      return task;
    });
  }
  private async assertAgentWriter(db:Db,taskId:string,writerId?:string) {
    if(!writerId)return;
    // Older Agents use the execution ID as the request trace. Other internal callers
    // can have an unrelated request trace without an associated run.
    const writer=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[writerId]));
    if(writer&&writer.taskId!==taskId)throw new ApiError(404,'RUN_NOT_FOUND','运行不属于此项目');
    if(writer&&!executionOperation(writer.operation)&&(writer.cancelRequestedAt||['interrupted','failed','unknown'].includes(writer.status)))
      throw new ApiError(409,'RUN_FINISHED','上级运行已结束，无法继续修改项目');
    return writer;
  }
  private async assertCurrentSummaryEvidence(db:Db,taskId:string,owner:Run|undefined,evidence:SummaryEvidence) {
    const stale=()=>new ApiError(409,'TASK_SUMMARY_STALE','任务事实已变化，请重新读取当前结果。');
    if(!owner||owner.taskId!==taskId||owner.goalId!==evidence.goalId||!['chat','resume'].includes(owner.operation))throw stale();
    const data=await loadActivityData(db,taskId);
    const goal=data.goals.find(goal=>goal.id===evidence.goalId);
    if(data.currentGoalId!==evidence.goalId||!goal||projectActivity(data,goal).reportSignature!==evidence.signature)throw stale();
  }
  async updateTask(id: string, expectedRevision: number, update: (task: Task, assets: Asset[]) => Promise<Task> | Task,writerId?:string,
    summary?:{runId:string;evidence:SummaryEvidence}): Promise<Task> {
    return this.db.transaction(async db=>{
      const current=await this.lockedTask(db,id);
      if(summary) {
        const owner=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[summary.runId]));
        await this.assertCurrentSummaryEvidence(db,id,owner,summary.evidence);
      }
      const writer=await this.assertAgentWriter(db,id,writerId);
      await checkRevision(db,current,expectedRevision);
      const assets=await this.assetsFor(db,id);
      const next=await update(current,assets);
      validateMaterialRefs(next.graph,assets);
      await this.persistTask(db,id,current.revision,next,'updated',undefined,{kind:writerId?'assistant':'human',...(writer?{runId:writer.id}:{})});
      return next;
    });
  }
  async listAssets(taskId: string): Promise<Asset[]> { return (await this.assetsFor(this.db,taskId)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)); }
  async getAsset(id: string): Promise<Asset | undefined> { return parse<Asset>(await this.db.one(`SELECT body FROM ${this.db.table('media_workflow_assets')} WHERE id=? AND task_id IN (${this.activeTaskIds()})`,[id])); }
  async insertAsset(asset: Asset) {
    await this.db.transaction(async db=>{
      const task=await this.lockedTask(db,asset.taskId);
      if (asset.nodeId && !task.graph.nodes.some(n=>n.id===asset.nodeId)) {
        const nodeRunId=asset.metadata.nodeRunId;
        const execution=task.graph.schemaVersion===2 && ['generated','layout','export'].includes(asset.kind) && typeof nodeRunId==='string'
          ? await db.one(`SELECT task_id,node_id FROM ${db.table('media_workflow_node_runs')} WHERE id=?`,[nodeRunId])
          : undefined;
        if (!execution || execution.task_id!==asset.taskId || execution.node_id!==asset.nodeId) throw new ApiError(404,'NODE_NOT_FOUND','Node does not exist');
      }
      const assets=await this.assetsFor(db,asset.taskId);
      if (asset.sourceId && !assets.some(a=>a.id===asset.sourceId&&a.kind==='source')) throw new ApiError(400,'INVALID_ASSET','Source asset does not belong to this task');
      if (['generated','layout'].includes(asset.kind)) {
        if (!asset.nodeId || !Number.isInteger(asset.version) || asset.version!<1) throw new ApiError(400,'INVALID_VERSION','Result node and version are required');
        if (assets.some(a=>a.nodeId===asset.nodeId&&a.kind===asset.kind&&a.version===asset.version)) throw new ApiError(409,'VERSION_CONFLICT','Result version already exists');
      }
      await this.persistAsset(db,asset);
    });
  }
  async saveUpload(taskId: string, assets: Asset[], update: (task: Task) => Task): Promise<Task> {
    return (await this.saveUploadWithReceipt(taskId,assets,update)).task;
  }
  async saveUploadWithReceipt(taskId:string,assets:Asset[],update:(task:Task)=>Task,receipt?:{id:string;fingerprint:string}):Promise<{task:Task;assets:Asset[];replay:boolean}> {
    return this.db.transaction(async db=>{
      const current=await this.lockedTask(db,taskId);
      const existing=await this.assetsFor(db,taskId);
      if(receipt){
        const previous=existing.filter(a=>object(a.metadata.uploadReceipt)&&a.metadata.uploadReceipt.id===receipt.id);
        if(previous.length){
          if(previous.some(a=>(a.metadata.uploadReceipt as Record<string,unknown>).fingerprint!==receipt.fingerprint)||previous.length!==(previous[0].metadata.uploadReceipt as Record<string,unknown>).count)
            throw new ApiError(409,'IDEMPOTENCY_CONFLICT','上传请求已用于不同内容，请核对原素材后重新上传。');
          previous.sort((a,b)=>Number((a.metadata.uploadReceipt as Record<string,unknown>).index)-Number((b.metadata.uploadReceipt as Record<string,unknown>).index));
          return {task:current,assets:previous,replay:true};
        }
        assets=assets.map((asset,index)=>({...asset,metadata:{...asset.metadata,uploadReceipt:{...receipt,index,count:assets.length}}}));
      }
      const previousRevision=current.revision;
      const next=update(current);
      if (assets.some(asset=>asset.taskId!==taskId)) throw new ApiError(400,'INVALID_ASSET','Asset does not belong to this task');
      validateMaterialRefs(next.graph,[...existing,...assets]);
      await this.persistTask(db,taskId,previousRevision,next,'upload');
      for (const asset of assets) await this.persistAsset(db,asset);
      return {task:next,assets,replay:false};
    });
  }
  async listRuns(taskId:string){return this.runsFor(this.db,taskId);}
  private async runsFor(db:Db,taskId: string): Promise<Run[]> {
    const rows=await db.many(`SELECT body,status,
      CASE WHEN json_extract(body,'$.operation')='execute' AND json_type(body,'$.imageNodeIds') IS NULL
        THEN json_extract(input_snapshot,'$.task.graph') END AS captured_graph
      FROM ${db.table('media_workflow_runs')}
      WHERE task_id=? AND task_id IN (${this.activeTaskIds(db)}) ORDER BY created_at,id`,[taskId]);
    const runs=rows.map(row=>{
      const run:Run={...JSON.parse(row.body),status:row.status};
      // Existing rows already have an immutable graph in the input snapshot.
      if(row.captured_graph) run.imageNodeIds=executionImageNodeIds(JSON.parse(row.captured_graph),run);
      return run;
    });
    await markUnconfirmedDispatch(db,taskId,runs);
    return runs;
  }
  async getRun(id: string): Promise<Run | undefined> {
    const row=await this.db.one(`SELECT body,status FROM ${this.db.table('media_workflow_runs')} WHERE id=? AND task_id IN (${this.activeTaskIds()})`,[id]);
    return row?{...JSON.parse(row.body),status:row.status}:undefined;
  }
  async createRun(run: Run) {
    await this.db.transaction(async db=>{
      const task=await this.lockedTask(db,run.taskId);
      if (run.nodeId && !task.graph.nodes.some(n=>n.id===run.nodeId)) throw new ApiError(404,'NODE_NOT_FOUND','Node does not exist');
      const assets=await this.assetsFor(db,run.taskId);run.inputRevision=task.revision;
      const workspace=await readWorkspace(db,task.id);
      if(run.operation==='execute'&&task.graph.schemaVersion===2&&active(workspace.goal)) {
        run.goalId=workspace.goal!.id;run.parentRunId=workspace.goal!.parentRunId;
        linkExecution(workspace.goal!,run,task);
        await writeWorkspace(db,task.id,workspace);
      }
      await this.persistRun(db,run,{run,task,assets,admission:{source:'human'},...(run.nodeId?{nodeIds:[run.nodeId]}:{})});
    });
  }
  async createInternalRun(run:Run, requestId:string, expectedRevision:number, planStepId?:string):Promise<Run> {
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,run.taskId);
      const fingerprint=JSON.stringify({operation:run.operation,scope:run.scope,nodeId:run.nodeId??null,parentRunId:run.parentRunId,expectedRevision,...(planStepId?{planStepId}:{})});
      const previous=await db.one(`SELECT run_id,fingerprint FROM ${db.table('media_workflow_run_requests')} WHERE task_id=? AND request_id=?`,[run.taskId,requestId]);
      if(previous) {
        if(previous.fingerprint!==fingerprint) throw new ApiError(409,'IDEMPOTENCY_CONFLICT','requestId was already used with different run inputs');
        const existing=await db.one(`SELECT body,status FROM ${db.table('media_workflow_runs')} WHERE id=?`,[previous.run_id]);
        if(!existing)throw new ApiError(409,'RUN_NOT_FOUND','Previously admitted run is unavailable');
        return {...JSON.parse(existing.body),status:existing.status};
      }
      await checkRevision(db,task,expectedRevision);
      const parent=await db.one(`SELECT task_id,body,status FROM ${db.table('media_workflow_runs')} WHERE id=?`,[run.parentRunId]);
      if(!parent || parent.task_id!==task.id)throw new ApiError(404,'RUN_NOT_FOUND','Parent run does not belong to this task');
      const parentRun:Run={...JSON.parse(parent.body),status:parent.status};run.goalId=parentRun.goalId;run.agentTaskId=parentRun.agentTaskId;
      if(parentRun.deliveryReview)throw new ApiError(409,'REVIEW_ONLY','本轮只检查已有成果，不能提交新的画布执行');
      const workspace=await readWorkspace(db,task.id);
      if(run.goalId)assertRunAuthority(workspace,parentRun);
      if(run.nodeId&&!task.graph.nodes.some(n=>n.id===run.nodeId))throw new ApiError(404,'NODE_NOT_FOUND','Node does not exist');
      const assets=await this.assetsFor(db,task.id);
      const records=workspace.goal?.acceptance?.items.some(item=>item.inputItemIds?.length)?await this.nodeRunsFor(db,task):[];
      const {currentAssets}=deliveryRecords(task,records,assets);
      const reuseOutputs=await this.selectedAncestorOutputs(db,task,run);
      const imageAdmission=admitImageExecution(task,workspace.goal?.id===run.goalId?workspace.goal:null,run,currentAssets,reuseOutputs);
      if(imageAdmission.imageNodeIds && parentRun.status!=='running')
        throw new ApiError(409,'RUN_FINISHED','自动生图需要正在运行的上级运行');
      run.inputRevision=task.revision;
      if(run.goalId) {
        linkExecution(workspace.goal!,run,task,planStepId);
        await writeWorkspace(db,task.id,workspace);
      }
      await this.persistRun(db,run,{run,task,assets,reuseOutputs,admission:{source:'agent',...imageAdmission},...(run.nodeId?{nodeIds:[run.nodeId]}:{})});
      await db.exec(`INSERT INTO ${db.table('media_workflow_run_requests')}(task_id,request_id,run_id,fingerprint,created_at) VALUES(?,?,?,?,?)`,[task.id,requestId,run.id,fingerprint,now()]);
      return run;
    });
  }
  async requestCancel(id:string):Promise<Run> {
    return this.db.transaction(async db=>{
      const owner=await db.one(`SELECT task_id FROM ${db.table('media_workflow_runs')} WHERE id=?`,[id]);if(!owner)throw new ApiError(404,'RUN_NOT_FOUND','Run does not exist');await this.lockedTask(db,owner.task_id);
      const run=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[id]))!;
      const w=await readWorkspace(db,run.taskId);
      if(run.operation==='delegate'&&['running','queued','unknown'].includes(run.status)){
        const a=w.agentTasks.find(a=>a.id===run.agentTaskId&&a.runId===run.id);
        if(a&&a.status!=='cancelled'){a.status='cancelled';a.updatedAt=now();event(w,run.taskId,'agent_task.cancel',{}, {agentTaskId:a.id,runId:run.id,goalId:run.goalId});}
      }
      await this.cancelOwnedRuns(db,run,w);
      return run;
    });
  }
  private async cancelOwnedRuns(db:Db,owner:Run,w:Workspace) {
    const children=owner.operation==='delegate'?await db.many(`SELECT body FROM ${db.table('media_workflow_runs')}
      WHERE task_id=? AND operation='execute' AND json_extract(body,'$.parentRunId')=?
        AND status IN ('queued','running','unknown')`,[owner.taskId,owner.id]):[];
    const interrupted:Run[]=[];
    for(const run of [owner,...children.map(row=>JSON.parse(row.body) as Run)]){
      if(!['queued','running','unknown'].includes(run.status)||run.cancelRequestedAt)continue;
      run.updatedAt=run.cancelRequestedAt=now();
      if(run.status==='queued'){run.status='interrupted';interrupted.push(run);}
      await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET status=?,body=? WHERE id=?`,[run.status,JSON.stringify(run),run.id]);
      await projectRun(db,run);await recordRunEvent(db,run,'cancel_requested',run.updatedAt);closeDeliveryOwner(w,run);
    }
    await writeWorkspace(db,owner.taskId,w);
    for(const run of interrupted)await this.collaborationTransition(db,run);
  }
  async appendConversationEvent(taskId:string,runId:string,input:ConversationEventInput):Promise<{event:ConversationEvent;created:boolean}> {
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,taskId);
      const run=await db.one(`SELECT task_id,body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[runId]);
      if(!run||run.task_id!==taskId)throw new ApiError(404,'RUN_NOT_FOUND','Run does not belong to this task');
      const previous=parse<ConversationEvent>(await db.one(`SELECT body FROM ${db.table('media_workflow_conversation_events')} WHERE task_id=? AND id=?`,[taskId,input.id]));
      if(previous) {
        const {taskId:_task,runId:oldRun,sequence:_sequence,createdAt:_created,...oldInput}=previous;
        if(oldRun!==runId||!isDeepStrictEqual(oldInput,input))throw new ApiError(409,'EVENT_CONFLICT','Event id already refers to another payload');
        return {event:previous,created:false};
      }
      if(input.summaryEvidence) {
        const owner=JSON.parse(run.body) as Run;
        await this.assertCurrentSummaryEvidence(db,taskId,owner,input.summaryEvidence);
      }
      if(input.nodeIds?.some(id=>!task.graph.nodes.some(n=>n.id===id)))throw new ApiError(400,'INVALID_EVENT','Canvas focus contains an unknown node');
      if(input.modelObservation){
        const owner=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[runId]));
        const observation=input.modelObservation,profile=owner?.modelSnapshot?.profiles.vision;
        if(!owner||owner.status!=='running'||owner.cancelRequestedAt||!profile||observation.snapshotId!==owner.modelSnapshot?.id||
          observation.profileId!==profile.id||observation.requestedModel!==profile.model)
          throw new ApiError(400,'INVALID_MODEL_OBSERVATION','视觉观察不匹配本轮固定的模型选择');
        const assets=await this.assetsFor(db,taskId);
        for(const image of observation.images){
          if(image.assetId){const asset=assets.find(a=>a.id===image.assetId);
            if(!asset||(image.version!==undefined&&image.version!==(asset.version??asset.createdAt)))
              throw new ApiError(400,'INVALID_MODEL_OBSERVATION','视觉观察不匹配本项目的素材版本');}
        }
      }
      if(input.relatedRunId) {
        const linked=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[input.relatedRunId,taskId]));
        if(!linked||linked.parentRunId!==runId)throw new ApiError(400,'INVALID_EVENT','Tool execution does not belong to this turn');
      }
      if(input.commandId) {
        const workspace=await readWorkspace(db,taskId);
        const command=Object.hasOwn(workspace.commands,input.commandId)?workspace.commands[input.commandId]:undefined;
        if(!command||JSON.parse(command.fingerprint).parentRunId!==runId)
          throw new ApiError(400,'INVALID_EVENT','Command does not belong to this turn');
      }
      if(input.resolvesToolCallIds?.length||input.resolvesToolCalls?.length) {
        const references=[...new Map([...(input.resolvesToolCallIds??[]).map(toolCallId=>({runId,toolCallId})),...(input.resolvesToolCalls??[])].map(ref=>[JSON.stringify([ref.runId,ref.toolCallId]),ref])).values()];
        const owner=JSON.parse(run.body) as Run;
        const allowedOrigins=new Set([runId]);
        if(owner.operation==='resume'&&owner.goalId){
          let ancestor=owner;
          while(ancestor.parentRunId&&!allowedOrigins.has(ancestor.parentRunId)){
            const parent=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[ancestor.parentRunId,taskId]));
            if(!parent||parent.goalId!==owner.goalId)break;
            allowedOrigins.add(parent.id);ancestor=parent;
          }
        }
        let afterConversationSequence:number|undefined;
        if(input.toolName==='run_nodes'){
          const linked=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[input.relatedRunId,taskId]));
          if(!linked||linked.operation!=='execute'||input.resolutionScope!==executionEvidenceScope(linked))throw new ApiError(400,'INVALID_EVENT','解决证据不匹配实际提交范围');
        }else{
          const workspace=await readWorkspace(db,taskId);
          const command=input.commandId&&Object.hasOwn(workspace.commands,input.commandId)?workspace.commands[input.commandId]:undefined;
          const saved=command&&JSON.parse(command.fingerprint);
          if(!saved||saved.parentRunId!==runId||!graphEditEvidenceScopes(String(input.toolName),saved.operations).includes(input.resolutionScope!))
            throw new ApiError(400,'INVALID_EVENT','解决证据不匹配已保存修改的工具、节点与字段范围');
          afterConversationSequence=command!.afterConversationSequence;
          if(afterConversationSequence===undefined)throw new ApiError(400,'INVALID_EVENT','修改回执缺少问题之后保存的依据');
        }
        for(const ref of references) {
          if(!allowedOrigins.has(ref.runId))throw new ApiError(400,'INVALID_EVENT','问题来源不属于本次恢复的同目标祖先调用');
          const row=await db.one(`SELECT body FROM ${db.table('media_workflow_conversation_events')} WHERE task_id=? AND run_id=? AND type='tool.failed' AND json_extract(body,'$.toolCallId')=? ORDER BY sequence DESC LIMIT 1`,[taskId,ref.runId,ref.toolCallId]);
          const failed=row?JSON.parse(row.body) as ConversationEvent:undefined;
          if(!failed||failed.toolName!==input.toolName||failed.problem?.submission!=='not_sent'||failed.problem.scope!==input.resolutionScope||
              (ref.runId!==runId&&Date.parse(failed.createdAt)>Date.parse(owner.createdAt))||
              (afterConversationSequence!==undefined&&failed.sequence>afterConversationSequence))throw new ApiError(400,'INVALID_EVENT','原问题缺少同范围的前置校验证据');
        }
      }
      if(input.readAssets?.length) {
        const assets=await this.assetsFor(db,taskId);
        for(const ref of input.readAssets) {
          const asset=assets.find(a=>a.id===ref.assetId);const stored=asset?.metadata.storage as {sha256?:string}|undefined;
          if(!asset||(ref.version!==undefined&&ref.version!==(asset.version??asset.createdAt))||(ref.sha256&&stored?.sha256&&ref.sha256!==stored.sha256))throw new ApiError(400,'INVALID_EVENT','读取回执不匹配本项目素材版本');
        }
      }
      const previousSequence=await db.one(`SELECT MAX(sequence) AS sequence FROM ${db.table('media_workflow_conversation_events')} WHERE task_id=?`,[taskId]);
      const event:ConversationEvent={...input,taskId,runId,sequence:Number(previousSequence?.sequence??0)+1,createdAt:now()};
      await db.exec(`INSERT INTO ${db.table('media_workflow_conversation_events')}(task_id,id,run_id,sequence,type,created_at,body) VALUES(?,?,?,?,?,?,?)`,[taskId,event.id,runId,event.sequence,event.type,event.createdAt,JSON.stringify(event)]);
      return {event,created:true};
    });
  }
  async listConversationEvents(taskId:string, options:{afterSequence?:number;limit?:number}={}):Promise<ConversationEvent[]> {
    const limit=options.limit??500;
    const rows=options.afterSequence!==undefined
      ? await this.db.many(`SELECT body FROM ${this.db.table('media_workflow_conversation_events')} WHERE task_id=? AND task_id IN (${this.activeTaskIds()}) AND sequence>? ORDER BY sequence LIMIT ?`,[taskId,options.afterSequence,limit])
      : await this.db.many(`SELECT body FROM ${this.db.table('media_workflow_conversation_events')} WHERE task_id=? AND task_id IN (${this.activeTaskIds()}) ORDER BY sequence DESC LIMIT ?`,[taskId,limit]);
    const events=rows.map(row=>JSON.parse(row.body) as ConversationEvent);
    return options.afterSequence===undefined?events.reverse():events;
  }
  async admitChat(taskId:string,input:ChatRequest):Promise<{task:Task;run:Run;created:boolean}> {
    input={...input,locale:normalizeLocale(input.locale)};
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,taskId);
      const fingerprint=JSON.stringify({message:input.message,...(input.locale?{locale:input.locale}:{}),nodeIds:input.nodeIds??[],contextRefs:input.contextRefs??[],...(input.canvasContext?.length?{canvasContext:input.canvasContext}:{}),replyTo:input.replyTo??null,...(input.continuedFromGoalId?{continuedFromGoalId:input.continuedFromGoalId}:{}),...(input.expectedGoalId?{expectedGoalId:input.expectedGoalId}:{}),...(input.reviewRequest?{reviewRequest:input.reviewRequest}:{})});
      const requestId=input.requestId?'chat:'+input.requestId:undefined;
      if(requestId) {
        const previous=await db.one(`SELECT run_id,fingerprint FROM ${db.table('media_workflow_run_requests')} WHERE task_id=? AND request_id=?`,[taskId,requestId]);
        if(previous) {
          if(previous.fingerprint!==fingerprint)throw new ApiError(409,'IDEMPOTENCY_CONFLICT','消息编号已用于其他内容');
          const row=await db.one(`SELECT body,status FROM ${db.table('media_workflow_runs')} WHERE id=?`,[previous.run_id]);
          if(!row)throw new ApiError(409,'RUN_NOT_FOUND','已受理的消息记录不可用');
          return {task,run:{...JSON.parse(row.body),status:row.status},created:false};
        }
      }
      if(input.nodeIds?.some(id=>!task.graph.nodes.some(node=>node.id===id)))throw new ApiError(404,'NODE_NOT_FOUND','引用节点已不存在，请重新选择');
      const assets=await this.assetsFor(db,taskId);
      const contextRefs=resolveChatRefs(input.contextRefs??[],assets);
      const canvasContext=input.canvasContext?.length
        ? resolveCanvasChatRefs(input.canvasContext,(await readCanvas(db,task)).images,input.nodeIds??[],contextRefs)
        : undefined;
      const positions=canvasContext?{canvasContext}:{};
      let workspace=await readWorkspace(db,taskId);
      if(await this.closeActivityGoal(db,task,workspace))await writeWorkspace(db,taskId,workspace);
      if(workspace.goal?.status==='completed'&&!workspace.activityClosures?.[workspace.goal.id]) {
        const pending=await db.one(`SELECT id FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND json_extract(body,'$.goalId')=? AND status IN ('queued','running','unknown') LIMIT 1`,[taskId,workspace.goal.id]);
        if(pending){workspace.goal.status='working';workspace.goal.updatedAt=now();await writeWorkspace(db,taskId,workspace);}
      }
      if(input.expectedGoalId&&workspace.goal?.id!==input.expectedGoalId)throw new ApiError(409,'ACTIVITY_CONFLICT','当前目标已变化，补充指令未发送，请重新选择任务');
      const continuation=input.continuedFromGoalId??(input.expectedGoalId&&workspace.goal&&['completed','stopped'].includes(workspace.goal.status)?workspace.goal.id:undefined);
      if(continuation) {
        const ancestor=workspace.goals.find(g=>g.id===continuation);
        if(!ancestor)throw new ApiError(404,'ACTIVITY_NOT_FOUND','历史任务不属于当前项目');
        if(workspace.goal&&!['stopped','completed'].includes(workspace.goal.status))throw new ApiError(409,'ACTIVITY_CONFLICT','当前项目还有未结束的任务，请先查看并完成或停止当前任务');
        if(!['stopped','completed'].includes(ancestor.status))throw new ApiError(409,'ACTIVITY_NOT_FINISHED','原任务尚未结束');
        if(input.replyTo)throw new ApiError(400,'INVALID_MESSAGE','历史继续不能回答另一个任务的问题');
      }
      let reviewSource:Goal|undefined;
      if(input.reviewRequest) {
        const request=input.reviewRequest;
        reviewSource=workspace.goals.find(g=>g.id===request.goalId);
        if(!reviewSource||input.replyTo||reviewSource.questions?.some(q=>q.status==='open')||request.goalId!==(continuation??input.expectedGoalId))throw new ApiError(409,'ACTIVITY_CONFLICT','检查必须明确关联所选任务，且应先处理尚未回答的问题');
        const report=deriveDeliveryReport(await this.loadDeliveryData(db,task,workspace,reviewSource));
        const pending=await db.one(`SELECT id FROM ${db.table('media_workflow_runs')} WHERE task_id=? AND json_extract(body,'$.goalId')=? AND status IN ('queued','running','unknown') LIMIT 1`,[taskId,reviewSource.id]);
        if(report.scopeHash!==request.scopeHash||pending||!report.batches.length||['waiting_run','needs_plan'].includes(report.status))throw new ApiError(409,'ACTIVITY_SCOPE_CHANGED','成果版本或检查范围已变化，请重新读取后选择检查范围');
      }
      const pending=workspace.goal?.questions?.find(question=>question.status==='open');
      const replyTo=input.replyTo??(workspace.goal?.status==='waiting_user'?pending?.id:undefined);
      let question=replyTo?workspace.goal?.questions?.find(question=>question.id===replyTo):undefined;
      if(replyTo&&(!question||question.status!=='open'||['stopped','completed'].includes(workspace.goal!.status)))
        throw new ApiError(409,'QUESTION_CLOSED','这个问题已处理或已停止，请读取最新状态后继续');
      const time=now();
      const run:Run={id:uuid(),taskId,operation:'chat',message:input.message,status:'queued',inputRevision:task.revision+1,
        ...(input.locale?{locale:input.locale}:{}),contextRefs,...positions,createdAt:time,updatedAt:time};
      const message={id:uuid(),role:'user' as const,text:input.message,refs:[],runId:run.id,contextRefs,...positions,
        ...(replyTo?{replyTo}:{}),createdAt:time};
      const next={...task,messages:[...task.messages,message],revision:task.revision+1,updatedAt:time};
      await this.persistTask(db,taskId,task.revision,next,'chat');
      // persistTask also appends the revision event. Continue from that state so
      // admitting the message cannot overwrite an event from this transaction.
      workspace=await readWorkspace(db,taskId);
      question=replyTo?workspace.goal?.questions?.find(question=>question.id===replyTo):undefined;
      ensureGoal(workspace,next,run);
      if(continuation)workspace.goal!.continuedFromGoalId=continuation;
      if(reviewSource&&input.reviewRequest) {
        if(continuation&&reviewSource.acceptance)workspace.goal!.acceptance={...structuredClone(reviewSource.acceptance),revision:1,sourceMessageIds:[...reviewSource.acceptance.sourceMessageIds,message.id]};
        const data=await this.loadDeliveryData(db,next,workspace,workspace.goal!);
        // The immutable review scope must include the same prospective chat
        // capture that persistRun writes below, including selected positions.
        data.runs.push(run);data.captured.set(run.id,next.graph);
        run.deliveryReview={mode:input.reviewRequest.mode,sourceGoalId:reviewSource.id,scopeHash:deriveDeliveryReport(data).scopeHash};
      }
      if(question) {
        question.status='answered';question.answer=input.message;question.answeredBy=message.id;question.answeredAt=time;
        event(workspace,taskId,'question.answered',{questionId:question.id,messageId:message.id},{goalId:run.goalId,runId:run.id});
      }
      event(workspace,taskId,'message.accepted',{messageId:message.id,nodeIds:input.nodeIds??[],contextRefs,...positions,replyTo},{goalId:run.goalId,runId:run.id});
      await writeWorkspace(db,taskId,workspace);
      await this.persistRun(db,run,{run,task:next,assets,...(input.nodeIds?.length?{nodeIds:input.nodeIds}:{})});
      if(requestId)await db.exec(`INSERT INTO ${db.table('media_workflow_run_requests')}(task_id,request_id,run_id,fingerprint,created_at) VALUES(?,?,?,?,?)`,[taskId,requestId,run.id,fingerprint,time]);
      return {task:next,run,created:true};
    });
  }
  async saveChat(taskId: string, update: (task: Task) => Task, run: Run, nodeIds?: string[]): Promise<Task> {
    return this.db.transaction(async db=>{
      const current=await this.lockedTask(db,taskId);
      if (nodeIds?.some(id=>!current.graph.nodes.some(n=>n.id===id))) throw new ApiError(404,'NODE_NOT_FOUND','Node does not exist');
      const previousRevision=current.revision;
      const next=update(current);
      const assets=await this.assetsFor(db,taskId);validateMaterialRefs(next.graph,assets);
      await this.persistTask(db,taskId,previousRevision,next,'chat');run.inputRevision=next.revision;
      const workspace=await readWorkspace(db,taskId);ensureGoal(workspace,next,run);await writeWorkspace(db,taskId,workspace);
      await this.persistRun(db,run,{run,task:next,assets,...(nodeIds?{nodeIds}:{})});
      return next;
    });
  }
  async nextQueued(lane?:'chat'|'execution'|'delegate'): Promise<Run | undefined> {
    const filter=lane==='chat'?" AND operation IN ('chat','resume')":lane==='delegate'?" AND operation='delegate'":lane==='execution'?" AND operation NOT IN ('chat','resume','delegate')":'';
    return parse<Run>(await this.db.one(`SELECT body FROM ${this.db.table('media_workflow_runs')} WHERE status='queued' AND task_id IN (${this.activeTaskIds()})${filter} AND id NOT IN (SELECT run_id FROM ${this.db.table('media_workflow_run_requests')} WHERE request_id LIKE 'delegate-wait:%') ORDER BY created_at,id LIMIT 1`));
  }
  private async unconfirmedDispatch(db:Db,taskId:string) {
    return (await unconfirmedDispatchRuns(db,taskId))[0];
  }
  async claimRun(id: string): Promise<boolean> {
    return this.db.transaction(async db=>{
      const row=await db.one(`SELECT body,input_snapshot FROM ${db.table('media_workflow_runs')} WHERE id=?`,[id]);
      const run=parse<Run>(row);
      if(!run||run.status!=='queued')return false;
      await this.lockedTask(db,run.taskId);
      if(this.models&&!run.modelSnapshot){
        const saved:ExecuteRequest=JSON.parse(row!.input_snapshot);
        if(requiredModelPurposes(run,saved).length){
          await this.transitionRun(db,id,'queued','failed','model_snapshot_missing','旧运行未记录模型选择，请检查当前模型设置并明确发起新任务。');return false;
        }
        run.modelSnapshot=localModelSnapshot();saved.run=run;
        await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET body=?,input_snapshot=? WHERE id=?`,[JSON.stringify(run),JSON.stringify(saved),id]);
      }
      const w=await readWorkspace(db,run.taskId);
      if(run.operation==='delegate'){
        const a=w.agentTasks.find(a=>a.id===run.agentTaskId);
        if(a?.status==='waiting_dependencies'&&a.runId===id&&active(w.goal)&&w.goal?.id===run.goalId)return false;
        if(!a||a.runId!==id||a.status!=='queued'){await this.transitionRun(db,id,'queued','interrupted','delegate_inactive');return false;}
      }
      if(run.operation==='execute'&&run.agentTaskId){
        const a=w.agentTasks.find(a=>a.id===run.agentTaskId);
        if(!a||a.runId!==run.parentRunId||a.status==='cancelled'){
          await this.transitionRun(db,id,'queued','interrupted','expert_inactive');return false;
        }
      }
      if(run.operation!=='chat'&&run.goalId&&(!active(w.goal)||w.goal?.id!==run.goalId)){
        await this.transitionRun(db,id,'queued','interrupted','goal_inactive');return false;
      }
      if(executionOperation(run.operation)&&await this.unconfirmedDispatch(db,run.taskId)){
        await this.transitionRun(db,id,'queued','interrupted','blocked_before_dispatch',dispatchPending);return false;
      }
      if(executionOperation(run.operation)&&await hasUnresolvedCanvasEdit(db,JSON.parse(row!.input_snapshot),true)){
        await this.transitionRun(db,id,'queued','interrupted','blocked_before_dispatch',unresolvedEditMessage);return false;
      }
      return this.transitionRun(db,id,'queued','running','claimed');
    });
  }
  async getSnapshot(id: string): Promise<ExecuteRequest | undefined> {
    const row=await this.db.one(`SELECT input_snapshot FROM ${this.db.table('media_workflow_runs')} WHERE id=? AND task_id IN (${this.activeTaskIds()})`,[id]);
    return row?JSON.parse(row.input_snapshot):undefined;
  }
  async finishRun(id: string, status: Run['status'], error?: string,reason='finished',failure?:ExecutionFailure) {
    await this.db.transaction(async db=>{
      const run=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=?`,[id]));
      if(!run)return;
      if(reason==='finished'&&executionOperation(run.operation)&&['running','unknown'].includes(run.status))
        await this.recordExecutionCompletion(db,run,status,error,failure);
      else await this.transitionRun(db,id,'running',status,reason,error,failure);
    });
  }
  private async recordExecutionCompletion(db:Db,run:Run,status:Run['status'],error?:string,failure?:ExecutionFailure) {
    if(run.status===status){
      if(status!=='unknown')return false;
      const previous=await db.one(`SELECT 1 FROM ${db.table('media_workflow_run_events')} WHERE run_id=?
        AND status='unknown' AND reason='agent_completion' LIMIT 1`,[run.id]);
      if(previous)return false;
      // This receipt changes dispatch knowledge without waking the coordinator a second time.
      run.updatedAt=now();if(error)run.error=error;else delete run.error;
      if(failure)run.failure=failure;
      await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET body=? WHERE id=?`,[JSON.stringify(run),run.id]);
      await projectRun(db,run);await recordRunEvent(db,run,'agent_completion',run.updatedAt);
    }else{
      if(!await this.transitionRun(db,run.id,run.status,status,'agent_completion',error,failure))return false;
    }
    return true;
  }
  async completeExecution(taskId:string,id:string,status:Run['status'],error?:string,failure?:ExecutionFailure) {
    return this.db.transaction(async db=>{
      const run=parse<Run>(await db.one(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE id=? AND task_id=?`,[id,taskId]));
      if(!run||!executionOperation(run.operation))throw new ApiError(404,'RUN_NOT_FOUND','未找到对应的执行运行');
      await this.lockedTask(db,taskId);
      if(run.status===status&&status!=='unknown')return false;
      if(!['running','unknown'].includes(run.status))throw new ApiError(409,'RUN_FINISHED','运行状态与回写不符');
      return this.recordExecutionCompletion(db,run,status,error,failure);
    });
  }
  private async nodeRunsFor(db:Db,task:Task):Promise<NodeRun[]> {
    return loadNodeRecords(db,task);
  }
  async listNodeRuns(taskId: string): Promise<NodeRun[]> {
    const task=await this.getTask(taskId);
    return task?this.nodeRunsFor(this.db,task):[];
  }
  async upsertNodeRun(record: NodeRun): Promise<NodeRun> {
    // stale is a read-time projection of the current canvas, never execution data.
    const {stale:_stale,...execution}=record;
    record=execution;
    return this.db.transaction(async db=>{
      const task=await this.lockedTask(db,record.taskId);
      const run=await db.one(`SELECT task_id,status,body,input_snapshot FROM ${db.table('media_workflow_runs')} WHERE id=?`,[record.runId]);
      if (!run || run.task_id!==record.taskId) throw new ApiError(404,'RUN_NOT_FOUND','Run does not belong to this task');
      const existing=parse<NodeRun>(await db.one(`SELECT body FROM ${db.table('media_workflow_node_runs')} WHERE id=?`,[record.id]));
      if (existing && (existing.runId!==record.runId || existing.taskId!==record.taskId || existing.nodeId!==record.nodeId || existing.nodeType!==record.nodeType || existing.definitionVersion!==record.definitionVersion)) throw new ApiError(409,'NODE_RUN_CONFLICT','Node execution identity cannot change');
      const captured=JSON.parse(run.input_snapshot) as ExecuteRequest;
      const node=captured.task.graph.nodes.find(n=>n.id===record.nodeId)??task.graph.nodes.find(n=>n.id===record.nodeId);
      if ((!node && !existing) || (node && (node.type!==record.nodeType || (node.definitionVersion??1)!==record.definitionVersion))) throw new ApiError(400,'INVALID_NODE_RUN','Node execution does not match a saved workflow node');
      if (existing) {
        if (existing.startedAt!==record.startedAt || !isDeepStrictEqual(existing.inputs,record.inputs) || !isDeepStrictEqual(existing.config,record.config) || existing.inputHash!==record.inputHash || !isDeepStrictEqual(existing.imageInputs,record.imageInputs)) throw new ApiError(409,'NODE_RUN_CONFLICT','Node execution inputs and config cannot change');
        if (!['running','unknown'].includes(existing.status)) {
          if (!isDeepStrictEqual(existing,record)) throw new ApiError(409,'NODE_RUN_CONFLICT','Completed node execution cannot change');
          return existing;
        }
        if (existing.status==='unknown' && record.status==='running') throw new ApiError(409,'NODE_RUN_CONFLICT','Unknown submission must be reconciled before retry');
      }
      const assets=await this.assetsFor(db,record.taskId);
      validateAssetValues(record.inputs,assets);validateAssetValues(record.outputs,assets);
      if(record.imageInputs){
        validateAssetValues(record.imageInputs,assets);
        for(const [key,ref] of Object.entries(record.imageInputs)){
          const asset=imageAsset(assets,ref.assetId);
          let slot:unknown;
          try{slot=JSON.parse(key);}catch{throw new ApiError(400,'INVALID_IMAGE_INPUT','图片来源位置无效');}
          if(!Array.isArray(slot)||slot.length!==3||JSON.stringify(slot)!==key||
            !captured.task.graph.nodes.some(n=>n.id===slot[0])||typeof slot[1]!=='string'||!Number.isSafeInteger(slot[2])||slot[2]<0||
            asset.version!==ref.version)throw new ApiError(400,'INVALID_IMAGE_INPUT','图片输入身份或版本无效');
          const [source,output,index]=slot;
          const action=captured.run.canvasAction;
          const editBase=action?.kind==='edit'&&action.contentId===key&&action.baseAssetId===ref.assetId&&assetIds(record.inputs.image).includes(ref.assetId);
          const matchedBinding=Object.entries(node?.data.inputsValues??{}).some(([name,binding])=>
            assetIds(record.inputs[name]).includes(ref.assetId)&&(binding.type==='collection'?binding.content:[binding]).some(member=>
              member.type==='ref'&&member.content[0]===source&&member.content[1]===output&&(member.content.length===2||workflowArrayIndex(member.content[2])===index)));
          if(editBase)continue;
          if(!matchedBinding)throw new ApiError(400,'INVALID_IMAGE_INPUT','图片来源与实际输入绑定不一致');
          const matches=(outputs:Record<string,unknown>|undefined)=>{
            const field=outputs?.[output],value=Array.isArray(field)?field[index]:index===0?field:undefined;
            return object(value)&&value.assetId===ref.assetId;
          };
          const pinned=captured.reuseOutputs?.[source];
          const evidence=pinned?matches(pinned):(
            await db.many(`SELECT body FROM ${db.table('media_workflow_node_runs')} WHERE task_id=? AND node_id=? AND status='succeeded' AND run_id=?`,[task.id,source,record.runId])
          ).some(row=>matches((JSON.parse(row.body) as NodeRun).outputs));
          if(!evidence)throw new ApiError(400,'INVALID_IMAGE_INPUT','图片输入与固定来源输出不一致');
        }
      }
      const adopting=captured.run.canvasAction?.kind==='update'&&captured.run.targetNodeIds?.includes(record.nodeId)&&record.status==='succeeded';
      const additions=new Map<string,string[]>();
      if(record.status==='succeeded'&&record.outputs){
        const action=captured.run.canvasAction;
        const candidate=node?.data.canvasRole==='candidate';
        const target=candidate&&action?.kind==='edit'&&captured.run.targetNodeIds?.includes(record.nodeId)?action.contentId:undefined;
        const images=new Map(assets.filter(asset=>asset.mimeType.startsWith('image/')).map(asset=>[asset.id,asset]));
        for(const [name,value] of Object.entries(record.outputs)){
          (Array.isArray(value)?value:[value]).forEach((output,index)=>{
            const asset=object(output)&&typeof output.assetId==='string'?images.get(output.assetId):undefined;
            if(!asset||candidate&&(!target||name!=='images'||asset.nodeId!==record.nodeId))return;
            const id=target??JSON.stringify([record.nodeId,name,index]);
            additions.set(id,[...(additions.get(id)??[]),asset.id]);
          });
        }
      }
      // Seed previously displayed numbers before registering a new result, including pre-upgrade histories.
      const workspace=additions.size?await readWorkspace(db,task.id):undefined;
      const needsSeed=[...additions.keys()].some(id=>!workspace?.imageVersionNumbers?.[id]);
      const before=adopting||needsSeed?await readCanvas(db,task):undefined;
      if(workspace){
        const numbers=workspace.imageVersionNumbers??={};
        let changed=false;
        for(const [id,ids] of additions){
          const history=numbers[id]??(before?.images.find(v=>v.id===id)?.versions??[]).map(({assetId,version})=>({assetId,version}));
          const known=new Map(history.map(v=>[v.assetId,v.version]));
          for(const v of task.imageSelections?.[id]?.history??[])known.set(v.assetId,v.version);
          let last=Math.max(0,...known.values());
          for(const assetId of ids)if(!known.has(assetId))known.set(assetId,++last);
          if(numbers[id]?.length===known.size)continue;
          numbers[id]=[...known].map(([assetId,version])=>({assetId,version}));changed=true;
        }
        if(changed)await writeWorkspace(db,task.id,workspace);
      }
      await db.exec(`INSERT INTO ${db.table('media_workflow_node_runs')}(id,run_id,task_id,node_id,node_type,definition_version,status,input_hash,started_at,finished_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,input_hash=excluded.input_hash,finished_at=excluded.finished_at,body=excluded.body`,
        [record.id,record.runId,record.taskId,record.nodeId,record.nodeType,record.definitionVersion,record.status,record.inputHash??null,record.startedAt,record.finishedAt??null,JSON.stringify(record)]);
      if(run.status==='unknown'&&existing&&['running','unknown'].includes(existing.status)&&!['running','unknown'].includes(record.status)){
        // Keep provenance when the upsert replaces the last outstanding node row with its final result.
        const receipt=await db.one(`SELECT reason FROM ${db.table('media_workflow_run_events')} WHERE run_id=? AND status='unknown'
          AND reason IN ('agent_completion','provider_scope_identified') ORDER BY sequence DESC LIMIT 1`,[record.runId]);
        if(receipt?.reason==='agent_completion')await recordRunEvent(db,JSON.parse(run.body),'provider_scope_identified',now());
      }
      if(adopting&&before){
        let next=task;
        for(const view of before.images.filter(v=>v.nodeId===record.nodeId)){
          const atStart=captured.run.canvasAction?.targetSelections?.[view.id];
          if(atStart?.assetId!==view.current.assetId||
            (task.imageSelections?.[view.id]?.selectionRevision??0)!==(captured.task.imageSelections?.[view.id]?.selectionRevision??0))continue;
          const value=record.outputs?.[view.output];
          const ref=(Array.isArray(value)?value[view.index]:view.index===0?value:undefined) as {assetId?:string}|undefined;
          if(!ref?.assetId||ref.assetId===view.current.assetId)continue;
          const asset=assets.find(a=>a.id===ref.assetId&&a.mimeType.startsWith('image/'));
          if(asset)next=withSelection(next,view,asset,assets,false);
        }
        if(next!==task)await this.persistTask(db,task.id,task.revision,{...next,revision:task.revision+1},'canvas.adopt',undefined,{kind:'system',runId:record.runId},undefined,Object.fromEntries(before.images.map(view=>[view.id,{assetId:view.current.assetId,...(view.current.assetVersion!==undefined?{version:view.current.assetVersion}:{})}])));
      }
      return record;
    });
  }
  async listResources(): Promise<WorkflowResource[]> { return (await this.db.many(`SELECT body FROM ${this.db.table('media_workflow_resources')} ORDER BY id`)).map(row=>JSON.parse(row.body)); }
  async createResource(resource: WorkflowResource) {
    await this.db.transaction(async db=>{
      await db.exec(`INSERT INTO ${db.table('media_workflow_resources')}(id,body) VALUES(?,?)`,[resource.id,JSON.stringify(resource)]);
      await projectResource(db,resource,1,now());
    });
  }
  async listTaskRevisions(taskId: string): Promise<TaskRevision[]> {
    return (await this.db.many(`SELECT task_id,revision,reason,recorded_at,body FROM ${this.db.table('media_workflow_task_revisions')} WHERE task_id=? AND task_id IN (${this.activeTaskIds()}) ORDER BY revision`,[taskId])).map(revisionRecord);
  }
  async getTaskRevision(taskId: string, revision: number): Promise<TaskRevision | undefined> {
    const row=await this.db.one(`SELECT task_id,revision,reason,recorded_at,body FROM ${this.db.table('media_workflow_task_revisions')} WHERE task_id=? AND task_id IN (${this.activeTaskIds()}) AND revision=?`,[taskId,revision]);
    return row?revisionRecord(row):undefined;
  }
  async listRunEvents(runId: string): Promise<RunEvent[]> {
    return (await this.db.many(`SELECT run_id,task_id,sequence,status,recorded_at,reason,error,body FROM ${this.db.table('media_workflow_run_events')} WHERE run_id=? AND task_id IN (${this.activeTaskIds()}) ORDER BY sequence`,[runId])).map(row=>({runId:row.run_id,taskId:row.task_id,sequence:Number(row.sequence),status:row.status,recordedAt:row.recorded_at,reason:row.reason,...(row.error?{error:row.error}:{}),run:JSON.parse(row.body)}));
  }
  async listResourceVersions(resourceId: string): Promise<ResourceVersion[]> {
    return (await this.db.many(`SELECT resource_id,version,recorded_at,body FROM ${this.db.table('media_workflow_resource_versions')} WHERE resource_id=? ORDER BY version`,[resourceId])).map(row=>({resourceId:row.resource_id,version:Number(row.version),recordedAt:row.recorded_at,resource:JSON.parse(row.body)}));
  }
}
