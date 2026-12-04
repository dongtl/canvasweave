import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Db } from './database.js';
import { backfillBusinessHistory } from './database-projections.js';
import { silentLogger, type AppLogger } from './logging.js';

const versions = [
  {version:1,name:'001_initial.sql'},
  {version:2,name:'002_business_history.sql'},
  {version:3,name:'003_generic_nodes.sql'},
  {version:4,name:'004_conversation_events.sql'},
  {version:5,name:'005_task_deletion.sql'},
  {version:6,name:'006_agent_workspace.sql'},
  {version:7,name:'007_prompt_resources.sql'},
  {version:8,name:'008_models.sql'}
] as const;

const requiredColumns: Record<string,string[]> = {
  media_workflow_model_settings: ['id','version','body'],
  media_workflow_model_checks: ['id','request_id','fingerprint','status','created_at','body'],
  media_workflow_prompt_resources: ['resource_key','body'],
  media_workflow_workspaces: ['task_id','body'],
  media_workflow_schema_migrations: ['version','name','checksum','applied_at'],
  media_workflow_tasks: ['id','revision','body','title','requirement','output_mode','output_count','created_at','updated_at','deleted_at'],
  media_workflow_assets: ['id','task_id','body','kind','node_id','version','source_id','page','filename','mime_type','url','metadata','created_at','storage_backend','storage_key','byte_size','sha256'],
  media_workflow_runs: ['id','task_id','status','body','input_snapshot','operation','node_id','input_revision','error','created_at','updated_at'],
  media_workflow_resources: ['id','body','name','version','recorded_at'],
  media_workflow_task_revisions: ['task_id','revision','reason','recorded_at','body'],
  media_workflow_task_nodes: ['task_id','node_id','type','label','position_x','position_y','prompt','operation_id','phase','data','body','revision'],
  media_workflow_task_edges: ['task_id','source_node_id','source_port_id','target_node_id','target_port_id','edge_id','ordinal','revision'],
  media_workflow_task_messages: ['task_id','message_id','ordinal','role','text','refs','created_at','revision','body'],
  media_workflow_resource_versions: ['resource_id','version','recorded_at','body'],
  media_workflow_run_events: ['run_id','sequence','task_id','status','recorded_at','reason','error','body'],
  media_workflow_node_runs: ['id','run_id','task_id','node_id','node_type','definition_version','status','input_hash','started_at','finished_at','body'],
  media_workflow_conversation_events: ['task_id','id','run_id','sequence','type','created_at','body'],
  media_workflow_run_requests: ['task_id','request_id','run_id','fingerprint','created_at']
};

async function verifyColumns(db: Db) {
  for (const [table,columns] of Object.entries(requiredColumns)) {
    const rows = await db.many(`PRAGMA table_info(${db.table(table)})`);
    const existing = new Set(rows.map(row=>row.name));
    const missing = columns.filter(column=>!existing.has(column));
    if (missing.length) throw new Error(`Database schema drift: ${table} is missing required columns: ${missing.join(', ')}`);
  }
}

/** Applies the checked-in migrations while holding a SQLite write transaction. */
export async function migrateDatabase(database: Db, autoMigrate = true, logger:AppLogger = silentLogger) {
  const started=performance.now();
  logger.info('database.migration_started','开始检查数据库表结构',{autoMigrate});
  const migrations = await Promise.all(versions.map(async version=>{
    const sql=(await readFile(new URL(`../migrations/${version.name}`,import.meta.url),'utf8')).replace(/\r\n/g,'\n');
    return {...version,sql,checksum:createHash('sha256').update(sql).digest('hex')};
  }));
  await database.transaction(async db=>{
    const exists=await db.one("SELECT name FROM sqlite_master WHERE type='table' AND name=?",['media_workflow_schema_migrations']);
    if (!exists && !autoMigrate) throw new Error('Database migrations are pending and automatic migration is disabled');
    if (!exists) await db.exec(`CREATE TABLE ${db.table('media_workflow_schema_migrations')} (version INTEGER PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL)`);
    const applied=await db.many(`SELECT version,name,checksum FROM ${db.table('media_workflow_schema_migrations')} ORDER BY version`);
    for (const [index,row] of applied.entries()) {
      const migration=migrations.find(item=>item.version===Number(row.version));
      if (!migration) throw new Error(`Database has an unknown or newer migration version: ${row.version}`);
      if (Number(row.version)!==index+1) throw new Error('Database migration version history contains a gap');
      if (row.name!==migration.name || row.checksum!==migration.checksum) throw new Error(`Database migration checksum drift at version ${row.version}`);
    }
    const pending=migrations.slice(applied.length);
    if (pending.length && !autoMigrate) throw new Error('Database migrations are pending and automatic migration is disabled');
    for (const migration of pending) {
      logger.info('database.migration_applying','正在执行表结构迁移',{version:migration.version,name:migration.name});
      // Keep the original migration files and checksums for existing SQLite databases.
      const sql=migration.sql.replace(/^\s*--.*$/gm,'').replaceAll('{{schema}}','');
      for (const statement of sql.split(';').map(s=>s.trim()).filter(Boolean)) await db.exec(statement);
      if (migration.version===2) await backfillBusinessHistory(db);
      await db.exec(`INSERT INTO ${db.table('media_workflow_schema_migrations')}(version,name,checksum,applied_at) VALUES(?,?,?,?)`,[migration.version,migration.name,migration.checksum,new Date().toISOString()]);
    }
    await verifyColumns(db);
  });
  logger.info('database.migration_completed','数据库表结构检查完成，迁移事务已提交',{version:versions.at(-1)?.version,durationMs:Math.round(performance.now()-started)});
}
