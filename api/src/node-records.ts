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

export async function unconfirmedDispatchRuns(db:Db,taskId:string) {
  // Until the original execution reports back it may still reach any later node in its graph.
  // Fresh edit commands also allocate fresh node IDs, so node ID alone cannot fence a duplicate.
  return db.many(`SELECT r.id FROM ${db.table('media_workflow_runs')} r WHERE r.task_id=? AND r.status='unknown'
    AND r.operation NOT IN ('chat','resume','delegate') AND (
      NOT EXISTS (SELECT 1 FROM ${db.table('media_workflow_run_events')} e WHERE e.run_id=r.id AND e.status='unknown' AND e.reason='agent_completion')
      OR (NOT EXISTS (SELECT 1 FROM ${db.table('media_workflow_run_events')} e WHERE e.run_id=r.id AND e.reason='provider_scope_identified')
        AND NOT EXISTS (SELECT 1 FROM ${db.table('media_workflow_node_runs')} n WHERE n.run_id=r.id AND n.status IN ('running','unknown'))))`,[taskId]);
}

export async function markUnconfirmedDispatch(db:Db,taskId:string,runs:Run[]) {
  const pending=runs.filter(run=>run.status==='unknown'&&!['chat','resume','delegate'].includes(run.operation));
  if(!pending.length)return;
  const unidentified=new Set((await unconfirmedDispatchRuns(db,taskId)).map(row=>String(row.id)));
  for(const run of pending)run.dispatchUnconfirmed=unidentified.has(run.id);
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
