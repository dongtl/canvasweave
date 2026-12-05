import type {Db} from './database.js';
import type {Asset,ConversationEvent,Goal,NodeRun,Run,Task,ActivityList,ActivitySummary} from './contracts.js';
import {ApiError} from './domain.js';
import {readWorkspace} from './workspace.js';
import {deriveDeliveryReport,goalImageWorkRequired} from './delivery.js';
import {sessionView} from './delivery-store.js';
import {activityGroups,projectActivity,redactDiagnostic,type ActivityData} from './activity.js';
import {loadNodeRecords} from './node-records.js';

export interface ActivityQuery {status?:string;query?:string;cursor?:string;limit?:number}
export async function loadActivityData(db:Db,taskId:string):Promise<ActivityData> {
  const row=await db.one(`SELECT body FROM ${db.table('media_workflow_tasks')} WHERE id=? AND deleted_at IS NULL`,[taskId]);
  if(!row)throw new ApiError(404,'TASK_NOT_FOUND','项目不存在');
  const task:Task=JSON.parse(row.body);const workspace=await readWorkspace(db,taskId);
  const goals=[...new Map([...workspace.goals,...(workspace.goal?[workspace.goal]:[])].map(g=>[g.id,g])).values()];
  const rows=await db.many(`SELECT body,status,input_snapshot FROM ${db.table('media_workflow_runs')} WHERE task_id=? ORDER BY created_at,rowid`,[taskId]);
  const runs:Run[]=rows.map(r=>({...JSON.parse(r.body),status:r.status}));
  const captured=new Map(rows.map((r,i)=>[runs[i].id,JSON.parse(r.input_snapshot).task.graph]));
  const assets:Asset[]=(await db.many(`SELECT body FROM ${db.table('media_workflow_assets')} WHERE task_id=?`,[taskId])).map(r=>JSON.parse(r.body));
  const records=await loadNodeRecords(db,task);
  const events:ConversationEvent[]=(await db.many(`SELECT body FROM ${db.table('media_workflow_conversation_events')} WHERE task_id=? ORDER BY sequence`,[taskId])).map(r=>JSON.parse(r.body));
  const reports=Object.fromEntries(goals.map(goal=>[goal.id,deriveDeliveryReport({task,goal,goals,runs,assets,records,captured,semanticRevision:workspace.semanticRevision,sessions:(workspace.deliverySessions??[]).map(sessionView),
    imageRequired:goalImageWorkRequired(task,goal,goals,runs,captured,workspace.events)})]));
  return {task,goals,currentGoalId:workspace.goal?.id,runs,assets,records,events,workspaceEvents:workspace.events,reports,closures:workspace.activityClosures,captured};
}
function pageLimit(query:ActivityQuery) {
  const n=query.limit??30;if(!Number.isInteger(n)||n<1||n>100)throw new ApiError(400,'INVALID_QUERY','每页数量应为 1 至 100');return n;
}
function decodeCursor(cursor?:string):[string,string]|undefined {
  if(!cursor)return;
  try {const value=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));if(Array.isArray(value)&&value.length===2&&value.every(v=>typeof v==='string'))return value as [string,string];}catch{}
  throw new ApiError(400,'INVALID_QUERY','分页位置无效，请刷新列表');
}
export function activitySummary(detail:ReturnType<typeof projectActivity>):ActivitySummary {
  const {requirements,runs,stages,outputs,sources,issues,openQuestions,delivery,historyFrozen,currentInputsChanged,notices,review,blockingActivityId,...summary}=detail;return summary;
}
export async function listActivities(db:Db,taskId:string,query:ActivityQuery={}):Promise<ActivityList> {
  const limit=pageLimit(query);const cursor=decodeCursor(query.cursor);
  if((query.query?.length??0)>200)throw new ApiError(400,'INVALID_QUERY','搜索内容过长');
  const data=await loadActivityData(db,taskId);const text=query.query?.normalize('NFKC').toLocaleLowerCase();
  const all=activityGroups(data).map(g=>activitySummary(projectActivity(data,g.goal,g.legacyRun)))
    .filter(a=>(!query.status||query.status==='all'||(query.status==='active'?['queued','running','reviewing'].includes(a.status):query.status==='attention'?(a.unresolvedSubmission||a.pendingIssueCount>0||['needs_input','needs_adjustment','needs_verification','not_checked','needs_plan'].includes(a.status)):a.status===query.status))&&(!text||a.requirement.normalize('NFKC').toLocaleLowerCase().includes(text)))
    .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||b.id.localeCompare(a.id));
  const selected=all.filter(a=>!cursor||a.updatedAt<cursor[0]||(a.updatedAt===cursor[0]&&a.id<cursor[1]));
  const activities=selected.slice(0,limit);const last=activities.at(-1);
  return {activities,...(selected.length>limit&&last?{nextCursor:Buffer.from(JSON.stringify([last.updatedAt,last.id])).toString('base64url')}:{})};
}
export async function activityDetail(db:Db,taskId:string,id:string) {
  const data=await loadActivityData(db,taskId);
  const group=activityGroups(data).find(g=>(g.goal?'goal:'+g.goal.id:'legacy:'+g.legacyRun!.id)===id);
  if(!group)throw new ApiError(404,'ACTIVITY_NOT_FOUND','任务记录不存在或不属于此项目');
  return projectActivity(data,group.goal,group.legacyRun);
}
export async function activityDiagnostics(db:Db,taskId:string,id:string,query:ActivityQuery={}) {
  const limit=pageLimit(query);const cursor=decodeCursor(query.cursor);const activity=await activityDetail(db,taskId,id);
  const entries=[...activity.issues.map(i=>({id:i.id,createdAt:i.createdAt,type:i.code,message:redactDiagnostic(i.message),runId:i.runId,submission:i.submission,state:i.state})),
    ...activity.runs.map(r=>({id:'run:'+r.id,createdAt:r.updatedAt,type:r.operation+'.'+r.status,message:redactDiagnostic(r.error??'已记录执行状态'),runId:r.id}))]
    .sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id))
    .filter(e=>!cursor||e.createdAt<cursor[0]||(e.createdAt===cursor[0]&&e.id<cursor[1]));
  const items=entries.slice(0,limit);const last=items.at(-1);
  return {items,...(entries.length>limit&&last?{nextCursor:Buffer.from(JSON.stringify([last.createdAt,last.id])).toString('base64url')}:{})};
}
