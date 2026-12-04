-- Additive migration. JSON bodies remain the complete compatibility representation.
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN title TEXT;
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN requirement TEXT;
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN output_mode TEXT;
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN output_count INTEGER;
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN created_at TEXT;
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN updated_at TEXT;
CREATE INDEX media_workflow_tasks_created ON {{schema}}media_workflow_tasks(created_at);
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN kind TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN node_id TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN version INTEGER;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN source_id TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN page INTEGER;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN filename TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN mime_type TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN url TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN metadata TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN created_at TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN storage_backend TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN storage_key TEXT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN byte_size BIGINT;
ALTER TABLE {{schema}}media_workflow_assets ADD COLUMN sha256 TEXT;
CREATE INDEX media_workflow_assets_node_version ON {{schema}}media_workflow_assets(task_id,node_id,kind,version);
CREATE INDEX media_workflow_assets_source ON {{schema}}media_workflow_assets(source_id);
CREATE INDEX media_workflow_assets_storage ON {{schema}}media_workflow_assets(storage_backend,storage_key);
ALTER TABLE {{schema}}media_workflow_runs ADD COLUMN operation TEXT;
ALTER TABLE {{schema}}media_workflow_runs ADD COLUMN node_id TEXT;
ALTER TABLE {{schema}}media_workflow_runs ADD COLUMN input_revision INTEGER;
ALTER TABLE {{schema}}media_workflow_runs ADD COLUMN error TEXT;
ALTER TABLE {{schema}}media_workflow_runs ADD COLUMN created_at TEXT;
ALTER TABLE {{schema}}media_workflow_runs ADD COLUMN updated_at TEXT;
CREATE INDEX media_workflow_runs_queue ON {{schema}}media_workflow_runs(status,created_at);
ALTER TABLE {{schema}}media_workflow_resources ADD COLUMN name TEXT;
ALTER TABLE {{schema}}media_workflow_resources ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE {{schema}}media_workflow_resources ADD COLUMN recorded_at TEXT;
CREATE TABLE {{schema}}media_workflow_task_revisions (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id), revision INTEGER NOT NULL,
  reason TEXT NOT NULL, recorded_at TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(task_id,revision)
);
CREATE TABLE {{schema}}media_workflow_task_nodes (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id), node_id TEXT NOT NULL,
  type TEXT NOT NULL, label TEXT NOT NULL, position_x DOUBLE PRECISION NOT NULL, position_y DOUBLE PRECISION NOT NULL,
  prompt TEXT, operation_id TEXT, phase TEXT, data TEXT NOT NULL, body TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(task_id,node_id)
);
CREATE INDEX media_workflow_nodes_type ON {{schema}}media_workflow_task_nodes(task_id,type);
CREATE INDEX media_workflow_nodes_operation ON {{schema}}media_workflow_task_nodes(operation_id);
CREATE TABLE {{schema}}media_workflow_task_edges (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id), source_node_id TEXT NOT NULL,
  target_node_id TEXT NOT NULL, ordinal INTEGER NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(task_id,source_node_id,target_node_id),
  FOREIGN KEY(task_id,source_node_id) REFERENCES {{schema}}media_workflow_task_nodes(task_id,node_id),
  FOREIGN KEY(task_id,target_node_id) REFERENCES {{schema}}media_workflow_task_nodes(task_id,node_id)
);
CREATE TABLE {{schema}}media_workflow_task_messages (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id), message_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, refs TEXT NOT NULL,
  created_at TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(task_id,message_id)
);
CREATE INDEX media_workflow_messages_order ON {{schema}}media_workflow_task_messages(task_id,ordinal);
CREATE TABLE {{schema}}media_workflow_resource_versions (
  resource_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_resources(id), version INTEGER NOT NULL,
  recorded_at TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(resource_id,version)
);
CREATE TABLE {{schema}}media_workflow_run_events (
  run_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_runs(id), sequence INTEGER NOT NULL,
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id), status TEXT NOT NULL,
  recorded_at TEXT NOT NULL, reason TEXT NOT NULL, error TEXT, body TEXT NOT NULL,
  PRIMARY KEY(run_id,sequence)
);
CREATE INDEX media_workflow_events_task ON {{schema}}media_workflow_run_events(task_id,recorded_at);
