# Configuration and startup

CanvasWeave has three services: the frontend provides the interface, the API stores projects and files, and the Agent executes registered tools and calls models. Model keys belong on the backend. Restart the Agent after changing model configuration, and restart the affected service after changing its address or other startup settings.

See [Using the canvas](usage.en.md) for image actions and the [Agent guide](agent-guide.en.md) for resource editing. Personal noncommercial use is free under the [license](../LICENSE); [commercial use](../COMMERCIAL_LICENSE.en.md) requires prior written permission.

## Docker Compose

Install Docker and its Compose plugin, then run from the repository root:

```sh
docker compose -f api/deploy/compose.yaml up --build -d
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). The first build downloads dependencies. Without model configuration, you can browse the workspace, upload materials, build flows manually, and use local operations with valid inputs. Chat orchestration, image generation, and AI editing require configured model access.

Create the Agent configuration only if it does not already exist. On macOS/Linux:

```sh
cp -n agent/.env.example agent/.env
```

On Windows PowerShell:

```powershell
if (-not (Test-Path -LiteralPath agent/.env)) {
    Copy-Item -LiteralPath agent/.env.example -Destination agent/.env -ErrorAction Stop
}
```

Edit `agent/.env` with your own key and enabled model identifiers, then start using it:

```sh
docker compose --env-file agent/.env -f api/deploy/compose.yaml up --build -d
```

The public Compose project is named **`canvasweave`**. Its named volumes are separate from the historical development project **`media-workflow`**. Do not reuse the historical project name when you want an isolated public installation. If port 8080 is occupied, set `WEB_PORT` to an available port. To run multiple installations, pass a different `-p` project name consistently to every Compose command for each installation.

Stop with:

```sh
docker compose -f api/deploy/compose.yaml down
```

Ordinary `down` retains named volumes. **`down -v` deletes them.** Use the same `-p` option if you chose a custom project name.

## Run from source

Use **Node.js 24+ and Python 3.11+**. Start each of the following terminals from the repository root.

### Terminal 1: API

```sh
cd api
npm ci
npm run dev
```

The API defaults to [http://127.0.0.1:8000](http://127.0.0.1:8000). Its `.env` is optional for the default local setup. If you need custom settings, use `cp -n api/.env.example api/.env` from the repository root on macOS/Linux, or this guarded PowerShell copy:

```powershell
if (-not (Test-Path -LiteralPath api/.env)) {
    Copy-Item -LiteralPath api/.env.example -Destination api/.env -ErrorAction Stop
}
```

### Terminal 2: Agent on Windows PowerShell

```powershell
cd agent
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.lock
if (-not (Test-Path -LiteralPath .env)) {
    Copy-Item -LiteralPath .env.example -Destination .env -ErrorAction Stop
}
# Edit .env with your own model configuration before continuing.
$env:AGENT_FONT_PATH = "C:/Windows/Fonts/msyh.ttc"
.\.venv\Scripts\python.exe -m uvicorn agent.main:app --host 127.0.0.1 --port 8001
```

For macOS/Linux:

```sh
cd agent
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
cp -n .env.example .env
# Edit .env with your own model configuration before continuing.
.venv/bin/python -m uvicorn agent.main:app --host 127.0.0.1 --port 8001
```

The Agent defaults to [http://127.0.0.1:8001](http://127.0.0.1:8001). For Chinese text layout, provide an installed font with the required glyphs through `AGENT_FONT_PATH`; see Fonts below.

### Terminal 3: frontend

```sh
cd frontend
npm ci
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The development proxy targets API port 8000 by default.

## Environment files

Source startup reads each backend service's own `.env`. Names such as `.env.local` and `.env.prod` are not loaded automatically by the API or Agent. Set `PLATFORM_ENV_FILE` explicitly to use another file. Process environment variables take precedence over file values. The Agent's `MODELS_ENV_FILE` can point to an additional file from which only model fields are read. Do not commit personal configuration.

Compose's `--env-file` supplies values for interpolation in the Compose definition. Containers use its internal service addresses and `/app/data` mounts; do not replace these with source-development loopback addresses.

## Model configuration

For multiple providers, use [the model guide](models.en.md). Set `MODEL_PROFILES_FILE=config/model-profiles.json` and only the key variables referenced by that file. The original Ark setup below remains supported.


Fill in your own `agent/.env`:

```dotenv
VOLCENGINE_API_KEY=your-own-volcengine-ark-key
DEMO_TEXT_MODEL=your-enabled-text-model-or-endpoint
IMAGE_MODEL=your-enabled-image-model-or-endpoint
ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
```

| Field | Purpose |
| --- | --- |
| `VOLCENGINE_API_KEY` | Your Volcengine Ark key; `ARK_API_KEY` is also supported |
| `DEMO_TEXT_MODEL` | Enabled text/vision model or Endpoint ID for chat and orchestration |
| `IMAGE_MODEL` | Enabled image model or Endpoint ID for generation and AI editing |
| `ARK_BASE_URL` | Provider API address; defaults to `https://ark.cn-beijing.volces.com/api/v3` |
| `MODEL_CONTEXT_PROFILES_FILE` | Optional model context capability registry; see `agent/agent/model_contexts.json` |

Seeing a model in an account catalogue does not mean API access is enabled. Text and image models are separate settings. For a closed endpoint, missing model, or permission error, verify the account and identifier before submitting more generation requests. Placeholder values in the example are not usable model identifiers.

Native adapters cover **Volcengine Ark, OpenAI and Gemini**, with explicit API forms and capabilities. See [model setup](models.en.md) for one-key templates, four-purpose selection and the optional Bifrost gateway. A changed base URL alone does not establish compatible image capabilities. Reference counts, image sizes, vision support, region access, availability, and charges depend on the model and account. Do not infer an unknown endpoint's capabilities from its identifier.

## Addresses and storage

| Service | Field | Default or meaning |
| --- | --- | --- |
| API | `API_HOST` / `API_PORT` | `127.0.0.1` / `8000` |
| API | `AGENT_URL` | `http://127.0.0.1:8001` |
| API | `SQLITE_PATH` / `STORAGE_PATH` | `data/development.sqlite` / `data/files` |
| Agent | `BUSINESS_API_URL` | `http://127.0.0.1:8000` |
| Agent | `AGENT_CHECKPOINT_PATH` | `data/checkpoints.sqlite` |
| API and Agent | `INTERNAL_TOKEN` | Must match on both services; local development has a built-in default, server environments must configure their own |
| Agent | `AGENT_FONT_PATH` | Path to an installed font used for local text layout |
| Both backends | `LOG_DIR` | Each service's own `logs` directory |
| Compose | `WEB_PORT` | `8080`, bound to the host loopback address |

Relative storage paths are resolved from the corresponding service directory. Source business data and files are in `api/data/`; checkpoints and editable Agent resources are in `agent/data/`. No external database or object storage is required.

To change the frontend development proxy, set `API_PROXY_TARGET` for the Vite process. From `frontend/`, PowerShell:

```powershell
$env:API_PROXY_TARGET = "http://127.0.0.1:8032"
npm run dev
```

macOS/Linux:

```sh
API_PROXY_TARGET=http://127.0.0.1:8032 npm run dev
```

## Fonts

Docker images include Noto CJK. Windows can use an installed font such as `C:/Windows/Fonts/msyh.ttc`. On macOS/Linux, install an appropriately licensed font containing the needed Chinese glyphs and set `AGENT_FONT_PATH` to its real path. Do not copy Windows system fonts into a release package.

## Language and local data

The **Language** selector offers English and Simplified Chinese. The browser language chooses the first-use default; a saved browser preference wins thereafter. Switching changes system text while preserving the project and draft. It does not translate source materials, stored conversations, user-defined names, or editable resources. New assistant requests use the selected locale by default; explicit user language requirements take precedence.

**Local storage does not mean offline AI inference.** Model features may send relevant text and selected images to the configured provider. Keys stay on the backend. Follow [Security and privacy](../SECURITY.en.md) when sharing logs or deploying the application.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| Page opens but requests fail | Frontend proxy target, API readiness, and port conflicts |
| Task stays queued or processing | API/Agent readiness, the specific run step, and whether a user choice or original-request verification is needed |
| Upload does not appear as a canvas image | Whether extraction or the relevant step has run; uploading only saves a file |
| Next step can be saved but not run | The preceding result is missing or stale; complete or update it first |
| Generation fails or endpoint is closed | Model ID, enabled access, balance, region, size, and reference-image limits |
| Missing Chinese glyphs or failed layout | A valid `AGENT_FONT_PATH` with the required glyphs |
| Unsure which images were used | Select the result and open View sources; reading materials and submitting images are separate records |
| Original request needs verification | Inspect or verify that request before resubmitting paid generation |

The API and Agent both provide `/health` and `/ready`. Source defaults are [API readiness](http://127.0.0.1:8000/ready) and [Agent readiness](http://127.0.0.1:8001/ready). Readiness checks do not call a model.

## Backups and deployment scope

Stop services before backing up **both `api/data/` and `agent/data/`**, retaining the business database, file storage, checkpoints, and editable Agent resources. Docker stores data in the two named local volumes; normal `down` retains them, while `down -v` deletes them.

This is a local, single-instance application. Internal tokens do not provide frontend user authentication. Do not expose the default installation directly to the public internet as a hosted service.
