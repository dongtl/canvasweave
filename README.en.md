![CanvasWeave](docs/images/hero.en.svg)

# CanvasWeave

**A self-hosted AI image workbench that connects conversation, source materials and an editable canvas.**

[中文](README.md) · [Usage guide](docs/usage.en.md) · [Configuration](docs/configuration.en.md) · [Commercial permission](COMMERCIAL_LICENSE.en.md)

> **Source available under a noncommercial licence.** Personal noncommercial use, learning and discussion are permitted under [LICENSE](LICENSE). Commercial use requires prior written permission. This is not an OSI-approved open-source licence. The project is under active development.

Start with a description or upload PPTX, DOCX, PDF and images. Discuss the task with the assistant, then generate images, revise a specific picture, choose versions, compose a layout and export results. The interface supports **English and Simplified Chinese** and displays **AI Media** as its workbench name.

![The actual workbench with reference material, a revised image, local layout and export](docs/images/workbench.en.png)

*Actual application UI with original demonstration artwork. Image-generation and editing responses are supplied by a local test substitute; this illustrates the workflow rather than real model quality. No customer material is included.*

## Choose your language

The first visit follows your browser language. Use the header language selector to switch between **English** and **中文**; your choice is remembered. Interface labels, canvas operations and task states update immediately. New assistant requests use the selected language unless you explicitly request another. Existing conversations, assets, names and edited prompts remain in their original language. Switching does not reset the canvas, drafts or an active request.

Public defaults and [Agent documentation](docs/agent-guide.en.md) are available in English.

## How you work

- **Describe or upload.** Start from text, pictures or supported documents. Your task determines the topic, style and output count.
- **Select a picture.** Replace it with an uploaded file, request an AI revision, inspect versions or view verified source inputs. Upload replacement, local layout and grid composition do not call an image model.
- **Continue from a node.** Click the action at the bottom of a node to add the next operation. A unique compatible output is bound automatically; ambiguous outputs, list items and branches require an explicit choice. Build first and run later.
- **Choose updates.** Compare AI revisions before selecting a version. Replacing a source preserves existing downstream results until you choose which ones to update.

![Add a step directly after the selected node](docs/images/next-step.en.png)

## Run with Docker Compose

From the repository root, with Docker and the Compose plugin installed. First create the local Agent configuration if it does not exist:

```sh
cp -n agent/.env.example agent/.env
docker compose -f api/deploy/compose.yaml up --build -d
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). The first build downloads dependencies. Browsing, uploads, manual workflow construction and local operations with available inputs work without model credentials.

For AI conversation, generation and editing, copy `agent/.env.example` to `agent/.env` only if it does not already exist, and supply your own enabled model or endpoint IDs and key. On macOS/Linux, use `cp -n agent/.env.example agent/.env`; on PowerShell, use `if (-not (Test-Path -LiteralPath agent/.env)) { Copy-Item -LiteralPath agent/.env.example -Destination agent/.env -ErrorAction Stop }`:

```dotenv
VOLCENGINE_API_KEY=your-own-key
DEMO_TEXT_MODEL=your-enabled-text-model-or-endpoint
IMAGE_MODEL=your-enabled-image-model-or-endpoint
ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
```

```sh
docker compose --env-file agent/.env -f api/deploy/compose.yaml up --build -d
```

Choose **Ark, direct OpenAI, direct Gemini, mixed providers or an optional external model gateway**. [Model setup](docs/models.en.md) includes one-key templates, purpose selection and explicit capability checks. Your account determines model access and billing; protocol support does not guarantee every model capability.

The public Compose project is named `canvasweave`, isolating its volumes from the historical development stack. If port 8080 is busy, set `WEB_PORT` to a free port; use different `-p` project names for multiple instances.

Stop with `docker compose -f api/deploy/compose.yaml down`. Avoid `down -v` unless you intend to delete persistent data.

## Model choices and traceable requests

Open **Model settings** at the bottom of the sidebar or in the top-right **…** menu to choose chat/planning, vision/review, generation and editing profiles independently. Credentials stay on the server. Configuration checks are free; live tests require confirmation. Each admitted task captures its models, so later setting changes do not switch an existing run. Result source details show requested versus reported model, ordered reference image hashes and the effective prompt. Optional [Bifrost deployment](docs/models.en.md#optional-bifrost-deployment) stays outside the default three-service stack.

## Develop from source

Requirements: **Node.js 24+ and Python 3.11+**. Start each service in a separate terminal, beginning at the repository root.

```sh
# API
cd api
npm ci
npm run dev
```

```sh
# Agent — macOS / Linux
cd agent
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
cp -n .env.example .env
# Edit .env. Set AGENT_FONT_PATH to an installed Chinese font for Chinese layout.
.venv/bin/python -m uvicorn agent.main:app --host 127.0.0.1 --port 8001
```

On Windows, use `.venv\Scripts\python.exe` and `if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env -ErrorAction Stop }`. An installed font such as `C:/Windows/Fonts/msyh.ttc` can be selected through `AGENT_FONT_PATH`. Do not redistribute system font files. The Docker image installs Noto CJK.

```sh
# Frontend
cd frontend
npm ci
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). API and Agent default to ports 8000 and 8001. See [configuration](docs/configuration.en.md) for environment files and troubleshooting.

## Architecture and data

The canvas shows one complete workflow: source extraction, prompts, processing steps and results share the same project state with chat. Manual editing remains available. Material-source links explain inputs; execution links determine scheduling. A source link alone never starts a run.

When chat continues, it reads current saved settings, image selections and relevant canvas changes. Current selections, historical executions and review outcomes remain separate facts. Long content and history are available on demand; conversation history, checkpoints and compaction continue to use the native harness.

![Local services, local persistence and optional external model requests](docs/images/architecture.en.svg)

| Component | Responsibility |
| --- | --- |
| `frontend/` | React, TypeScript, Vite and FlowGram; conversation, canvas and image actions |
| `api/` | Fastify and Node.js; tasks, versioned graphs, assets, execution and local SQLite/files |
| `agent/` | FastAPI, Deep Agents and LangGraph; document tools, orchestration and model adapters |

No external database or object storage is required. Source-run application data lives in `api/data/`; checkpoints and user-edited Agent resources live in `agent/data/`. Back up both. Docker uses local named volumes.

**Local storage does not mean offline AI.** Relevant text and selected images may be sent to the configured model service. Provider keys belong on the backend and must not be committed.

## Current boundaries

- Designed primarily for personal, single-instance use. It does not provide a complete public SaaS authentication or multi-tenant permission system.
- The canvas manages pictures and processing steps; it is not a full vector/layer editor. AI revision can redraw details and needs human comparison.
- Document extraction depends on the file structure. Scanned documents may need vision-enabled analysis; searchable text is not guaranteed.
- Source inspection reports verifiable input relationships, not guaranteed visual fidelity. Missing historical evidence is shown explicitly.
- Only registered nodes/tools are executable. Arbitrary code sandboxes, universal provider support and full loop sub-canvases are outside the current scope.

## Tests and contribution

Run `npm test` and `npm run build` in both `api/` and `frontend/`. In the Agent virtual environment, run `python -m unittest discover -s tests`.

`npm run test:business` in `api/` uses temporary storage and a loopback model substitute. See the [integration guide](api/test/integration/README.md). The publication includes controlled local validation scripts only. Checking real model quality and availability is separate and may incur charges.

The [canvas/harness integration check](tests/integration/README.md) connects a real local API to native checkpoints and an offline model, using temporary databases to verify continuation after manual edits and checkpoint reopening. It makes no external model calls.

Read [CONTRIBUTING.en.md](CONTRIBUTING.en.md), [SECURITY.en.md](SECURITY.en.md) and [third-party notices](THIRD_PARTY_NOTICES.md) before contributing or redistributing. Commercial use, including internal business operations, hosted services, integrations and commercial content production, requires prior written permission; see [COMMERCIAL_LICENSE.en.md](COMMERCIAL_LICENSE.en.md). Third-party components retain their own licences. An [English licence translation](LICENSE.en.md) is provided; the Chinese text of [LICENSE](LICENSE) governs.
