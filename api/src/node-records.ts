import type {Db} from './database.js';
import type {Asset,ExecuteRequest,NodeRun,Run,Task} from './contracts.js';
import {nodeResultIsStale} from './workflow-staleness.js';

import {readWorkspace,type Workspace} from './workspace.js';
import {canvasState} from './canvas-images.js';
import {applyCanvasFreshness} from './canvas-updates.js';

export async function loadRunEvidence(db:Db,taskId:string) {
  const rows=await db.many(`SELECT body,status,input_snapshot FROM ${db.table('media_workflow_runs')} WHERE task_id=? ORDER BY created_at,rowid`,[taskId]);
  const runs:Run[]=rows.map(row=>({...JSON.parse(row.body),status:row.status}));
  const captured=new Map(rows.map((row,index)=>[runs[index].id,(JSON.parse(row.input_snapshot) as ExecuteRequest).task.graph]));
  return {runs,captured};
}

/** Shared ordering/freshness boundary for delivery and activity projections. */
async function graphRecords(db:Db,task:Task,capturedGraphs?:Map<string,Task['graph']>):Promise<NodeRun[]> {
  const rows=await db.many(`SELECT n.body,r.input_snapshot FROM ${db.table('media_workflow_node_runs')} n JOIN ${db.table('media_workflow_runs')} r ON r.id=n.run_id WHERE n.task_id=? ORDER BY n.started_at,n.rowid`,[task.id]);
  const graphs=capturedGraphs??new Map<string,Task['graph']>();
  return rows.map(row=>{
    const record=JSON.parse(row.body) as NodeRun;
    let graph=graphs.get(record.runId);
    if(!graph){
      graph=(JSON.parse(row.input_snapshot) as ExecuteRequest).task.graph;
      graphs.set(record.runId,graph);
    }
    return {...record,stale:nodeResultIsStale(graph,task.graph,record.nodeId)};
  });
}

interface RecordSources {captured?:Map<string,Task['graph']>;workspace?:Workspace}
export async function readCanvas(db:Db,task:Task,existingRuns?:Run[],sources:RecordSources={}) {
  const captured=sources.captured??new Map<string,Task['graph']>();
  const records=await graphRecords(db,task,captured);
  const runs:Run[]=existingRuns??(await db.many(`SELECT body FROM ${db.table('media_workflow_runs')} WHERE task_id=? ORDER BY created_at,rowid`,[task.id])).map(r=>JSON.parse(r.body));
  const assets:Asset[]=(await db.many(`SELECT body FROM ${db.table('media_workflow_assets')} WHERE task_id=?`,[task.id])).map(r=>JSON.parse(r.body));
  const {imageVersionNumbers}=sources.workspace??await readWorkspace(db,task.id);
  return {...applyCanvasFreshness({...canvasState(task,assets,records,runs,imageVersionNumbers),captured}),runs};
}
export async function loadNodeRecords(db:Db,task:Task,runs?:Run[],sources:RecordSources={}):Promise<NodeRun[]> {
  if(!task.imageSelections || !Object.keys(task.imageSelections).length)return graphRecords(db,task,sources.captured);
  return (await readCanvas(db,task,runs,sources)).records;
}
