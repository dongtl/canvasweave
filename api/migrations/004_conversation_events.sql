-- Portable SQLite/PostgreSQL DDL. Render {{schema}} using the existing migration runner.
CREATE TABLE {{schema}}media_workflow_conversation_events (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id),
  id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_runs(id),
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY(task_id,id),
  UNIQUE(task_id,sequence)
);
CREATE INDEX media_workflow_conversation_events_run ON {{schema}}media_workflow_conversation_events(run_id,sequence);
CREATE TABLE {{schema}}media_workflow_run_requests (
  task_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_tasks(id),
  request_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES {{schema}}media_workflow_runs(id),
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,request_id)
);
