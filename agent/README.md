# CanvasWeave Agent

FastAPI, Deep Agents and LangGraph provide conversation orchestration and tool execution. Documents are parsed locally. AI conversation, generation and editing call the configured provider. The API owns projects and assets; the Agent keeps local checkpoints and editable resources.

## Development

Use Python 3.11+. Create a virtual environment and install with `python -m pip install -r requirements.lock`. Copy `.env.example` to `.env` only if it does not exist, then enter your own key and enabled model IDs.

Run `python -m uvicorn agent.main:app --host 127.0.0.1 --port 8001`. The virtual environment uses `Scripts/python.exe` on Windows and `bin/python` on macOS/Linux. Set `AGENT_FONT_PATH` to an installed font for local text layout. Chinese requires a CJK-capable font; the container includes Noto CJK.

Run `python -m unittest discover -s tests`. Ordinary tests use local substitutes and do not measure real model quality.

## Resources and language

Defaults are in `agent/profiles/`, `agent/roles.py` and `agent/skills/`. User edits go to runtime storage and do not overwrite bundled files. Public defaults use English and general examples. The user decides subject, count, style and execution scope.

Requests use their captured UI language by default. Explicit user language requirements take precedence. Existing materials and user-edited resources retain their text.

The provider adapter currently targets Volcengine Ark. Availability, image-reference and size limits depend on the model. `/health` checks the process; `/ready` checks checkpoint storage without a model call.

See the [overview](../README.en.md), [configuration](../docs/configuration.en.md), [Agent guide](../docs/agent-guide.en.md) and [third-party licences](THIRD_PARTY_LICENSES.md).
