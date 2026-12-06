import {scrubText} from './logging.js';
import type {FastifyInstance} from 'fastify';
import type {Store} from './store.js';
import {ApiError,fail,nonempty,object} from './domain.js';
import type {RecordDeliveryObservation, RecordDeliveryReview, Run, StartDeliverySession} from './contracts.js';
import {contextQuery,changesQuery} from './canvas-context.js';
export async function notifyCancelledAttempt(store:Store,owner:Run,emit:(id:string,type:string,data:unknown)=>void,cancel:(id:string)=>Promise<boolean>){
 const children=owner.operation==='delegate'?(await store.listRuns(owner.taskId)).filter(run=>
  run.parentRunId===owner.id&&run.operation==='execute'&&run.cancelRequestedAt):[];
 const affected=[owner,...children];
 for(const run of affected)emit(run.taskId,'run.updated',run);
 await Promise.all(affected.filter(run=>run.cancelRequestedAt&&['running','unknown'].includes(run.status)).map(run=>cancel(run.id)));
}
export function registerWorkspaceRoutes(app:FastifyInstance,store:Store,internal:(req:any)=>Promise<void>,emit:(id:string,type:string,data:unknown)=>void,config:{agentUrl?:string;internalToken?:string;readinessTimeoutMs?:number},cancel:(runId:string)=>Promise<boolean>){
 const body=(req:any):Record<string,any>=>{if(!object(req.body))fail('INVALID_BODY','JSON object required');return req.body;};
 const activityQuery=(input:Record<string,unknown>)=>{
   for(const key of ['status','query','cursor'])if(input[key]!==undefined&&typeof input[key]!=='string')fail('INVALID_QUERY','查询参数无效');
   return {status:input.status as string|undefined,query:input.query as string|undefined,cursor:input.cursor as string|undefined,...(input.limit!==undefined?{limit:Number(input.limit)}:{})};
 };
 app.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/api/tasks/:id/activities',req=>store.listActivities(req.params.id,activityQuery(req.query)));
 app.get<{Params:{id:string;activityId:string}}>('/api/tasks/:id/activities/:activityId',req=>store.activityDetail(req.params.id,req.params.activityId));
 app.get<{Params:{id:string;activityId:string};Querystring:Record<string,unknown>}>('/api/tasks/:id/activities/:activityId/diagnostics',req=>store.activityDiagnostics(req.params.id,req.params.activityId,activityQuery(req.query)));
 for(const prefix of ['/api','/internal']){const options=prefix==='/internal'?{preHandler:internal}:{};
  const writer=(headers:Record<string,unknown>)=>prefix==='/internal'?String(headers['x-agent-run-id']??headers['x-request-id']??''):undefined;
  app.get<{Params:{id:string}}>(`${prefix}/tasks/:id/workspace`,options,req=>store.workspace(req.params.id));
  app.get<{Params:{id:string};Querystring:Record<string,unknown>}>(`${prefix}/tasks/:id/canvas-context`,options,req=>store.canvasContext(req.params.id,contextQuery(req.query)));
  app.get<{Params:{id:string};Querystring:Record<string,unknown>}>(`${prefix}/tasks/:id/canvas-changes`,options,req=>store.canvasChanges(req.params.id,changesQuery(req.query)));
  app.get<{Params:{id:string};Querystring:{afterSequence?:string}}>(`${prefix}/tasks/:id/observations`,options,async req=>{const n=Number(req.query.afterSequence??0);if(!Number.isSafeInteger(n)||n<0)fail('INVALID_QUERY','Invalid sequence');const w=await store.workspace(req.params.id);return{events:w.events.filter(e=>e.sequence>n),sequence:w.events.at(-1)?.sequence??0,semanticRevision:w.semanticRevision,layoutRevision:w.layoutRevision};});
  app.post<{Params:{id:string}}>(`${prefix}/tasks/:id/commands`,options,async req=>{const input=body(req);if(['__proto__','constructor','prototype'].includes(input.commandId)||!nonempty(input.commandId,128)||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0||!Array.isArray(input.operations))fail('INVALID_COMMAND','commandId, expectedRevision and operations required');const result:any=await store.command(req.params.id,input,{kind:prefix==='/internal'?'assistant':'human'});emit(req.params.id,'task.updated',result.task);emit(req.params.id,'workspace.updated',await store.workspace(req.params.id));return result;});
  app.post<{Params:{id:string}}>(`${prefix}/tasks/:id/workspace/entries`,options,async req=>{const input=body(req);if(!['fact','note','review','memory'].includes(input.kind)||!nonempty(input.title,500)||typeof input.content!=='string'||(input.id!==undefined&&!nonempty(input.id,128))||(input.refs!==undefined&&(!Array.isArray(input.refs)||!input.refs.every(object)))||(input.status!==undefined&&!nonempty(input.status,100)))fail('INVALID_ENTRY','Invalid workspace entry');const entry=await store.saveEntry(req.params.id,input,writer(req.headers));emit(req.params.id,'workspace.updated',await store.workspace(req.params.id));return entry;});
  app.post<{Params:{id:string;agentTaskId:string}}>(`${prefix}/tasks/:id/agent-tasks/:agentTaskId/control`,options,async req=>{
   const input=body(req);
   if(!['steer','cancel'].includes(input.action)||(input.action==='steer'&&!nonempty(input.message)))fail('INVALID_CONTROL','Invalid control');
   const result=await store.controlAgentTask(req.params.id,req.params.agentTaskId,input.action,input.message,writer(req.headers));
   if(input.action==='cancel'&&result.run)await notifyCancelledAttempt(store,result.run,emit,cancel);
   emit(req.params.id,'workspace.updated',await store.workspace(req.params.id));return result;
  });
 }
 app.get<{Params:{id:string};Querystring:{goalId?:string}}>('/internal/tasks/:id/delivery',{preHandler:internal},req=>{
  if(req.query.goalId!==undefined&&!nonempty(req.query.goalId,128))fail('INVALID_QUERY','Invalid goal ID');
  return store.deliveryReport(req.params.id,req.query.goalId);
 });
 const publishDelivery = async<T>(id:string, update:Promise<T>)=>{
  const result=await update;
  emit(id,'workspace.updated',await store.workspace(id));
  return result;
 };
 const delivery='/internal/tasks/:id/delivery/sessions';
 app.post<{Params:{id:string}}>(delivery,{preHandler:internal},req=>
  publishDelivery(req.params.id,store.startDeliverySession(req.params.id,body(req) as StartDeliverySession)));
 app.post<{Params:{id:string;sessionId:string}}>(delivery+'/:sessionId/observations',{preHandler:internal},req=>
  publishDelivery(req.params.id,store.recordDeliveryObservation(req.params.id,req.params.sessionId,body(req) as RecordDeliveryObservation)));
 app.post<{Params:{id:string;sessionId:string}}>(delivery+'/:sessionId/reviews',{preHandler:internal},req=>
  publishDelivery(req.params.id,store.recordDeliveryReview(req.params.id,req.params.sessionId,body(req) as RecordDeliveryReview)));
 const stop=async(taskId:string,expected?:string)=>{
  const result=await store.stopGoal(taskId,expected);
  const pending=result.runs.filter(run=>run.goalId===result.goal?.id&&run.cancelRequestedAt&&['running','unknown'].includes(run.status));
  await Promise.all(pending.map(run=>cancel(run.id)));
  emit(taskId,'workspace.updated',await store.workspace(taskId));
  for(const run of result.runs)emit(taskId,'run.updated',run);
  return result;
 };
 app.post<{Params:{id:string}}>('/api/tasks/:id/goal/stop',async req=>{if(req.body!==undefined&&!object(req.body))fail('INVALID_BODY','停止参数无效');const expected=(req.body as Record<string,unknown>|undefined)?.expectedGoalId;if(expected!==undefined&&!nonempty(expected,128))fail('INVALID_GOAL','目标编号无效');return stop(req.params.id,expected as string|undefined);});
 app.post<{Params:{id:string}}>('/internal/tasks/:id/goal',{preHandler:internal},async req=>{const input=body(req);if(!nonempty(input.parentRunId,128)||(input.status!==undefined&&!['active','analyzing','working','waiting_run','waiting_user','deliverable','completed','stopped'].includes(input.status))||(input.plan!==undefined&&!Array.isArray(input.plan))||(input.constraints!==undefined&&!Array.isArray(input.constraints))||(input.requirement!==undefined&&!nonempty(input.requirement)))fail('INVALID_GOAL','Invalid goal');const result=await store.updateGoal(req.params.id,input);if(input.status==='stopped')await stop(req.params.id,result.id);emit(req.params.id,'workspace.updated',await store.workspace(req.params.id));return result;});
 app.post<{Params:{id:string}}>('/internal/tasks/:id/agent-tasks',{preHandler:internal},async req=>{const input=body(req);if(!['requestId','parentRunId','role','title'].every(key=>nonempty(input[key],500))||!nonempty(input.instructions)||(input.context!==undefined&&typeof input.context!=='string')||['dependsOn','inputRefs'].some(key=>input[key]!==undefined&&(!Array.isArray(input[key])||!input[key].every((s:unknown)=>nonempty(s,128)))))fail('INVALID_AGENT_TASK','Invalid delegation');const result=await store.delegate(req.params.id,input);emit(req.params.id,'workspace.updated',await store.workspace(req.params.id));emit(req.params.id,'run.updated',result.run);return result;});
 app.post<{Params:{id:string}}>('/internal/tasks/:id/questions',{preHandler:internal},async req=>{
  const input=body(req);
  if(!nonempty(input.id,128)||!nonempty(input.parentRunId,128)||!nonempty(input.text)||
    !Array.isArray(input.options)||input.options.length>8||!input.options.every((value:unknown)=>nonempty(value,500))||
    !Array.isArray(input.nodeIds)||input.nodeIds.length>100||!input.nodeIds.every((value:unknown)=>nonempty(value,128)))
    fail('INVALID_QUESTION','问题、选项或引用节点无效');
  const question=await store.askQuestion(req.params.id,input as any);
  emit(req.params.id,'workspace.updated',await store.workspace(req.params.id));return question;
 });
 app.post<{Params:{id:string;agentTaskId:string}}>('/internal/tasks/:id/agent-tasks/:agentTaskId/result',{preHandler:internal},async req=>{const input=body(req);if(!nonempty(input.runId,128)||!nonempty(input.summary)||(input.artifactRefs!==undefined&&!Array.isArray(input.artifactRefs)))fail('INVALID_RESULT','Invalid agent result');return store.agentResult(req.params.id,req.params.agentTaskId,input);});
 const resources=async(method:'GET'|'PUT',input?:unknown)=>{
  if(!config.agentUrl||!config.internalToken)fail('AGENT_NOT_CONFIGURED','Agent resources unavailable',503);
  try{
   const response=await fetch(new URL('/v1/agent-resources',config.agentUrl),{method,headers:{'x-internal-token':config.internalToken!,'content-type':'application/json'},...(method==='PUT'?{body:JSON.stringify(input)}:{}),signal:AbortSignal.timeout(config.readinessTimeoutMs??5000)});
   const result=await response.json();
   if(!response.ok){const detail=object(result)?(typeof result.detail==='string'?result.detail:object(result.error)&&typeof result.error.message==='string'?result.error.message:undefined):undefined;throw new ApiError(response.status,response.status===409?'AGENT_RESOURCE_CONFLICT':'AGENT_RESOURCES_ERROR',scrubText(detail??'Agent resource request failed',[config.internalToken!],500));}
   if(!object(result)||!Array.isArray(result.skills))fail('INVALID_AGENT_RESOURCES','Agent resources response is invalid',502);
   return result;
  }catch(error){if(error instanceof ApiError)throw error;return fail('AGENT_RESOURCES_UNAVAILABLE','Agent resources unavailable',503);}
 };
 for(const method of ['GET','PUT'] as const)app.route({method,url:'/api/agent-resources',handler:req=>resources(method,method==='PUT'?body(req):undefined)});
 app.get('/api/resources/skills',async()=>{const result=await resources('GET');return{skills:(result!.skills as Record<string,unknown>[]).map(({files,...skill})=>skill)};});
}
