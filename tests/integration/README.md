# Canvas / harness integration

This controlled regression connects the real Fastify/SQLite API to the installed native DeepAgents/LangGraph harness. Only the model responses are replaced with an offline test model. It creates temporary files/databases and requires no model key or running application.

It verifies manual prompt changes, node deletion and exact image selection during a tool loop, fresh data in the next actual model request, reopening a SQLite checkpoint, bounded history pagination, and no additional image-generation submission. Native compaction, overflow and archive reading are also covered by `agent/tests/test_canvas_harness_context.py`.

Install the normal `api/` and `agent/` dependencies first. From the repository root:

```sh
cd api
CANVAS_TEST_PYTHON=../agent/.venv/bin/python node --import tsx --test ../tests/integration/canvas-harness.test.mjs
```

PowerShell:

```powershell
cd api
$env:CANVAS_TEST_PYTHON = (Resolve-Path ../agent/.venv/Scripts/python.exe).Path
node --import tsx --test ../tests/integration/canvas-harness.test.mjs
```

Without `CANVAS_TEST_PYTHON`, the runner uses the repository's Agent virtual environment if present, then `python` on Windows or `python3` elsewhere. Local loopback connections must be allowed by the test environment.

Run the native harness tests from `agent/` with its virtual environment active:

```sh
python -m unittest tests.test_canvas_harness_context tests.test_canvas_read_context
```

These checks establish state delivery, native context handling and API integration. They do not measure a real model's creative quality or its ability to follow every visual reference.
