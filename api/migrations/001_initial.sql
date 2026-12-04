-- Managed by the startup migration runner. {{schema}} is a validated quoted prefix.
-- Legacy installations with these four tables are adopted without replacing rows.
CREATE TABLE IF NOT EXISTS {{schema}}media_workflow_tasks (
  id text PRIMARY KEY,
  revision integer NOT NULL,
  body text NOT NULL
);
CREATE TABLE IF NOT EXISTS {{schema}}media_workflow_assets (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES {{schema}}media_workflow_tasks(id),
  body text NOT NULL
);
CREATE INDEX IF NOT EXISTS media_workflow_assets_task_id ON {{schema}}media_workflow_assets(task_id);
CREATE TABLE IF NOT EXISTS {{schema}}media_workflow_runs (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES {{schema}}media_workflow_tasks(id),
  status text NOT NULL,
  body text NOT NULL,
  input_snapshot text NOT NULL
);
CREATE INDEX IF NOT EXISTS media_workflow_runs_status ON {{schema}}media_workflow_runs(status);
CREATE INDEX IF NOT EXISTS media_workflow_runs_task_id ON {{schema}}media_workflow_runs(task_id);
CREATE TABLE IF NOT EXISTS {{schema}}media_workflow_resources (
  id text PRIMARY KEY,
  body text NOT NULL
);
