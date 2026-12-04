-- Retain task contents, assets and history; hide deleted tasks from ordinary access.
ALTER TABLE {{schema}}media_workflow_tasks ADD COLUMN deleted_at TEXT;
