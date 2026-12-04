-- Prompt text is stored separately from workflow Skills and task instructions.
CREATE TABLE {{schema}}media_workflow_prompt_resources (resource_key TEXT PRIMARY KEY, body TEXT NOT NULL);
