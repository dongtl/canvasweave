import type { Asset, Run, Task, WorkflowResource } from './contracts.js';
import type { Db } from './database.js';

const textOrNull = (value: unknown) => typeof value === 'string' ? value : null;

/** Call only inside the transaction that writes the owning business record. */
export async function projectTask(db: Db, task: Task, reason: string, recordedAt: string, legacyEdges = false) {
  await db.exec(`UPDATE ${db.table('media_workflow_tasks')} SET title=?,requirement=?,output_mode=?,output_count=?,created_at=?,updated_at=? WHERE id=?`,
    [task.title,task.requirement,task.outputMode??null,task.count??null,task.createdAt,task.updatedAt,task.id]);
  await db.exec(`DELETE FROM ${db.table('media_workflow_task_edges')} WHERE task_id=?`,[task.id]);
  await db.exec(`DELETE FROM ${db.table('media_workflow_task_nodes')} WHERE task_id=?`,[task.id]);
  await db.exec(`DELETE FROM ${db.table('media_workflow_task_messages')} WHERE task_id=?`,[task.id]);
  for (const node of task.graph.nodes) {
    await db.exec(`INSERT INTO ${db.table('media_workflow_task_nodes')}(task_id,node_id,type,label,position_x,position_y,prompt,operation_id,phase,data,body,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [task.id,node.id,node.type,node.data.label,node.position.x,node.position.y,textOrNull(node.data.prompt),textOrNull(node.data.operationId),textOrNull(node.data.phase),JSON.stringify(node.data),JSON.stringify(node),task.revision]);
  }
  for (const [ordinal,edge] of task.graph.edges.entries()) {
    if (legacyEdges) {
      await db.exec(`INSERT INTO ${db.table('media_workflow_task_edges')}(task_id,source_node_id,target_node_id,ordinal,revision) VALUES(?,?,?,?,?)`,
        [task.id,edge.sourceNodeID,edge.targetNodeID,ordinal,task.revision]);
    } else {
      await db.exec(`INSERT INTO ${db.table('media_workflow_task_edges')}(task_id,source_node_id,source_port_id,target_node_id,target_port_id,edge_id,ordinal,revision) VALUES(?,?,?,?,?,?,?,?)`,
        [task.id,edge.sourceNodeID,edge.sourcePortID??'',edge.targetNodeID,edge.targetPortID??'',edge.id??null,ordinal,task.revision]);
    }
  }
  for (const [ordinal,message] of task.messages.entries()) {
    await db.exec(`INSERT INTO ${db.table('media_workflow_task_messages')}(task_id,message_id,ordinal,role,text,refs,created_at,revision,body) VALUES(?,?,?,?,?,?,?,?,?)`,
      [task.id,message.id,ordinal,message.role,message.text,JSON.stringify(message.refs),message.createdAt,task.revision,JSON.stringify(message)]);
  }
  await db.exec(`INSERT INTO ${db.table('media_workflow_task_revisions')}(task_id,revision,reason,recorded_at,body) VALUES(?,?,?,?,?)`,
    [task.id,task.revision,reason,recordedAt,JSON.stringify(task)]);
}

export async function projectAsset(db: Db, asset: Asset) {
  const raw = asset.metadata.storage;
  const storage = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  await db.exec(`UPDATE ${db.table('media_workflow_assets')} SET kind=?,node_id=?,version=?,source_id=?,page=?,filename=?,mime_type=?,url=?,metadata=?,created_at=?,storage_backend=?,storage_key=?,byte_size=?,sha256=? WHERE id=?`,
    [asset.kind,asset.nodeId??null,asset.version??null,asset.sourceId??null,asset.page??null,asset.filename,asset.mimeType,asset.url,JSON.stringify(asset.metadata),asset.createdAt,
      textOrNull(storage.backend),textOrNull(storage.key),Number.isSafeInteger(storage.byteSize)&&Number(storage.byteSize)>=0?storage.byteSize:null,textOrNull(storage.sha256),asset.id]);
}

export async function projectRun(db: Db, run: Run) {
  await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET operation=?,node_id=?,input_revision=?,error=?,created_at=?,updated_at=? WHERE id=?`,
    [run.operation,run.nodeId??null,run.inputRevision,run.error??null,run.createdAt,run.updatedAt,run.id]);
}

/** The owning run row must be locked before allocating its next event sequence. */
export async function recordRunEvent(db: Db, run: Run, reason: string, recordedAt: string) {
  const previous = await db.one(`SELECT MAX(sequence) AS sequence FROM ${db.table('media_workflow_run_events')} WHERE run_id=?`,[run.id]);
  const sequence = Number(previous?.sequence ?? 0) + 1;
  await db.exec(`INSERT INTO ${db.table('media_workflow_run_events')}(run_id,sequence,task_id,status,recorded_at,reason,error,body) VALUES(?,?,?,?,?,?,?,?)`,
    [run.id,sequence,run.taskId,run.status,recordedAt,reason,run.error??null,JSON.stringify(run)]);
}

export async function projectResource(db: Db, resource: WorkflowResource, version: number, recordedAt: string) {
  await db.exec(`UPDATE ${db.table('media_workflow_resources')} SET name=?,version=?,recorded_at=? WHERE id=?`,[resource.name,version,recordedAt,resource.id]);
  await db.exec(`INSERT INTO ${db.table('media_workflow_resource_versions')}(resource_id,version,recorded_at,body) VALUES(?,?,?,?)`,[resource.id,version,recordedAt,JSON.stringify(resource)]);
}

export async function backfillBusinessHistory(db: Db) {
  const recordedAt = new Date().toISOString();
  for (const row of await db.many(`SELECT body FROM ${db.table('media_workflow_tasks')}`)) await projectTask(db,JSON.parse(row.body),'legacy_import',recordedAt,true);
  for (const row of await db.many(`SELECT body FROM ${db.table('media_workflow_assets')}`)) await projectAsset(db,JSON.parse(row.body));
  for (const row of await db.many(`SELECT body,status FROM ${db.table('media_workflow_runs')}`)) {
    const run: Run = {...JSON.parse(row.body),status:row.status};
    await db.exec(`UPDATE ${db.table('media_workflow_runs')} SET body=? WHERE id=?`,[JSON.stringify(run),run.id]);
    await projectRun(db,run);await recordRunEvent(db,run,'legacy_import',recordedAt);
  }
  for (const row of await db.many(`SELECT body FROM ${db.table('media_workflow_resources')}`)) await projectResource(db,JSON.parse(row.body),1,recordedAt);
}
