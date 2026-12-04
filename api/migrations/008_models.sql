CREATE TABLE {{schema}}media_workflow_model_settings (
  id INTEGER PRIMARY KEY CHECK (id=1),
  version INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE TABLE {{schema}}media_workflow_model_checks (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body TEXT NOT NULL
);
