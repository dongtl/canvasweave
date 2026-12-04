-- Preserve prior graphs and rebuild only the current edge projection for port-aware links.
CREATE TABLE {{schema}}media_workflow_task_edges_v2 (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id),
  source_node_id TEXT NOT NULL, source_port_id TEXT NOT NULL DEFAULT '',
  target_node_id TEXT NOT NULL, target_port_id TEXT NOT NULL DEFAULT '',
  edge_id TEXT, ordinal INTEGER NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(task_id,source_node_id,source_port_id,target_node_id,target_port_id),
  FOREIGN KEY(task_id,source_node_id) REFERENCES {{schema}}media_workflow_task_nodes(task_id,node_id),
  FOREIGN KEY(task_id,target_node_id) REFERENCES {{schema}}media_workflow_task_nodes(task_id,node_id)
);
INSERT INTO {{schema}}media_workflow_task_edges_v2(task_id,source_node_id,target_node_id,ordinal,revision)
  SELECT task_id,source_node_id,target_node_id,ordinal,revision FROM {{schema}}media_workflow_task_edges;
DROP TABLE {{schema}}media_workflow_task_edges;
ALTER TABLE {{schema}}media_workflow_task_edges_v2 RENAME TO media_workflow_task_edges;
CREATE TABLE {{schema}}media_workflow_node_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_runs(id),
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id),
  node_id TEXT NOT NULL, node_type TEXT NOT NULL, definition_version INTEGER NOT NULL,
  status TEXT NOT NULL, input_hash TEXT, started_at TEXT NOT NULL, finished_at TEXT, body TEXT NOT NULL
);
CREATE INDEX media_workflow_node_runs_task ON {{schema}}media_workflow_node_runs(task_id,started_at);
CREATE INDEX media_workflow_node_runs_run ON {{schema}}media_workflow_node_runs(run_id,node_id);
