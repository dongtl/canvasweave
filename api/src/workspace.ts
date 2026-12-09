import {isDeepStrictEqual} from 'node:util';
import type {Db} from './database.js';
import type {Run,Task,Workflow,Goal,AgentTask,WorkspaceEntry,TaskEvent,DeliverySession} from './contracts.js';
import {ApiError,now,uuid} from './domain.js';
import type {ActivityClosure} from './activity.js';
export interface StoredDeliverySession extends DeliverySession {requestKey:string}
// Display allocation only. Asset and execution evidence and current selection stay in their owning records.
export type ImageVersionNumbers=Record<string,Array<{assetId:string;version:number}>>;
export interface Workspace {imageVersionNumbers?:ImageVersionNumbers;goal:Goal|null;goals:Goal[];agentTasks:Array<AgentTask & {fingerprint:string}>;entries:WorkspaceEntry[];events:TaskEvent[];semanticRevision:number;layoutRevision:number;commands:Record<string,{fingerprint:string;result:unknown;afterConversationSequence?:number}>;deliverySessions?:StoredDeliverySession[];activityClosures?:Record<string,ActivityClosure>}
export async function readWorkspace(db:Db,taskId:string):Promise<Workspace>{const row=await db.one(`SELECT body FROM ${db.table('media_workflow_workspaces')} WHERE task_id=?`,[taskId]);return row?JSON.parse(row.body):{goal:null,goals:[],agentTasks:[],entries:[],events:[],semanticRevision:0,layoutRevision:0,commands:{}};}
export async function writeWorkspace(db:Db,taskId:string,w:Workspace){if(w.goal){const index=w.goals.findIndex(g=>g.id===w.goal!.id);if(index>=0)w.goals[index]=w.goal;}await db.exec(`INSERT INTO ${db.table('media_workflow_workspaces')}(task_id,body) VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET body=excluded.body`,[taskId,JSON.stringify(w)]);}
export function event(w:Workspace,taskId:string,type:string,data:unknown={},links:Partial<TaskEvent>={}):TaskEvent{const e={id:uuid(),taskId,sequence:(w.events.at(-1)?.sequence??0)+1,type,source:'api',data,createdAt:now(),...links};w.events.push(e);return e;}
export function active(goal:Goal|null|undefined){return !!goal&&!['stopped','completed','waiting_user','deliverable'].includes(goal.status);}
export function assertActive(w:Workspace,goalId?:string){if(!active(w.goal)||w.goal?.id!==goalId)throw new ApiError(409,'GOAL_STOPPED','目标已停止或等待用户，请重新确认目标');}
export function assertRunAuthority(w:Workspace,run:Run,replayCompletedGoal=false){
  if(!replayCompletedGoal||w.goal?.status!=='completed'||w.goal.id!==run.goalId)assertActive(w,run.goalId);
  const a=run.operation==='delegate'?w.agentTasks.find(a=>a.id===run.agentTaskId):undefined;
  if(run.cancelRequestedAt||(run.operation==='delegate'&&(!a||a.runId!==run.id||a.status==='cancelled')))throw new ApiError(409,'RUN_CANCELLED','运行已取消或已被新的专家尝试替代');
  if(['interrupted','failed','unknown'].includes(run.status))throw new ApiError(409,'RUN_FINISHED','上级运行已结束或结果待确认，无法继续操作');
}
export function ensureGoal(w:Workspace,task:Task,run:Run){if(!w.goal||['stopped','completed'].includes(w.goal.status)){w.goal={id:uuid(),taskId:task.id,parentRunId:run.id,requirement:run.message??task.requirement,status:'active',plan:[],constraints:[],resumeCount:0,createdAt:now(),updatedAt:now()};w.goals.push(w.goal);event(w,task.id,'goal.created',{}, {goalId:w.goal.id,runId:run.id});}else{w.goal.status='active';w.goal.resumeCount=0;}run.goalId=w.goal.id;return w.goal;}
export function semantic(graph:Workflow){return {...graph,nodes:graph.nodes.map(({position,...node})=>node)};}
function sameSemantics(old:Task,next:Task){
  const selected=(task:Task)=>Object.fromEntries(Object.entries(task.imageSelections??{}).map(([id,s])=>[id,[s.current.assetId,s.selectionRevision]]));
  return isDeepStrictEqual(semantic(old.graph),semantic(next.graph))&&isDeepStrictEqual(selected(old),selected(next));
}
export function versions(w:Workspace,old:Task,next:Task){if(!sameSemantics(old,next))w.semanticRevision++;if(!isDeepStrictEqual(old.graph.nodes.map(n=>[n.id,n.position]),next.graph.nodes.map(n=>[n.id,n.position])))w.layoutRevision++;}
export async function checkRevision(db:Db,task:Task,expected:number){if(task.revision===expected)return;const row=await db.one(`SELECT body FROM ${db.table('media_workflow_task_revisions')} WHERE task_id=? AND revision=?`,[task.id,expected]);if(!row||!sameSemantics(JSON.parse(row.body),task))throw new ApiError(409,'REVISION_CONFLICT','工作流内容已变化，请读取最新状态');}
