-- Task row locking serializes the shared workspace, commands and durable outbox.
CREATE TABLE {{schema}}media_workflow_workspaces (task_id TEXT PRIMARY KEY, body TEXT NOT NULL);
