# Local integration checks

Install all three services from the root README, prepare `agent/.venv`, and run `npm run build` in API and frontend.

From `api/`:

```sh
npm run test:business
```

For Chinese layout checks, set the non-sensitive `AGENT_FONT_PATH` before starting. It is passed to the isolated child process.

The check starts an independent API, the real Python Agent and a loopback model substitute. It uses synthetic documents, isolated SQLite and temporary files. It does not read real environment files, customer projects or provider keys. Reports go to ignored `api/artifacts/`. This validates contracts and execution rather than real model quality.

The publication contains controlled local scripts and their dependencies. `test-ux.mjs` and `test-web.mjs` add interface checks. Browser scripts require Playwright: set `PLAYWRIGHT_MODULE` to its module entry and `CHROME_BIN` to an installed browser. These optional dependencies do not affect unit tests or builds.

Fixtures asserting Chinese labels explicitly select Chinese. From `frontend/`, run `node tests/integration/workbench-i18n.mjs` and `node tests/integration/canvas-i18n.mjs` to check English controls, dialogs, draft preservation and canvas actions through actual language selectors.

Real model quality needs a separately configured account, enabled endpoints and an explicit spending decision. Ordinary CI should not call paid providers. Never commit private configuration or outputs.

For the first-creation flow, run `node test/integration/test-creation-usability.mjs` from `api/` after building. Set `AGENT_PYTHON`, `PLAYWRIGHT_MODULE` and `CHROME_BIN` as above. This starts an isolated production-wired API, real Agent and frontend with workers disabled and an unreachable loopback model endpoint. It tests mixed uploads, a lost chat receipt without duplicate runs, optional renaming, synthetic-key registration and purpose persistence across restart, language draft retention, read-only unknown-outcome recovery and a phone viewport. It never uses real keys, live projects or paid providers.

Run `npm run test:running` from `api/` after a deployment to check the instance actually serving the page. Set `PLAYWRIGHT_MODULE` and optional `CHROME_BIN` as above; `API_BASE_URL` defaults to `http://127.0.0.1:8000` and `WEB_BASE_URL` to `http://127.0.0.1:5173`. This check starts no services, sends only GET/HEAD/OPTIONS, blocks browser mutations, and never creates tasks or calls a model. It checks readiness, catalogues, resources, model settings, and visible settings/library controls. Set `RUNNING_TASK_ID` to an existing project to also inspect its assets/history/canvas entries, operation picker and mixed-file upload control without changing it. Reports go to ignored `artifacts/running-workbench/`, or `RUNNING_ARTIFACTS`. Missing routes or UI entries fail the check rather than treating an unrelated checkout's build as deployment success.

For the multi-image gallery, run `node test/integration/test-image-gallery.mjs` from `api/` with `PLAYWRIGHT_MODULE` and `CHROME_BIN` (or `BROWSER_EXECUTABLE_PATH`). It starts a temporary Vite server and mocks every API request. The real canvas is checked with 120 synthetic images: four-preview limits, loading, provenance filters, exact chat/operation selection, version changes, keyboard focus, remembered state, project isolation, Chinese and a 390px phone layout. Only an explicitly submitted mock chat is sent; no live projects, environment files or providers are used. Optional `GALLERY_ARTIFACTS` selects the ignored evidence directory.

For the multi-model contract, run `node test/integration/test-models.mjs` from `api/`. Set optional `AGENT_PYTHON` to an existing interpreter with the locked Agent dependencies, and `AGENT_FONT_PATH` for bilingual local layout. The script starts the production-wired API and real Agent on separate temporary ports. Synthetic OpenAI/Gemini HTTP services assert separate credentials, tool round trips, actual ordered image bytes, intermediate conversation/vision routing, direct replacement, edit versions, composition, local layout/ZIP and one-submission unknown handling. Its configuration and files are isolated under ignored `api/artifacts/`; inherited real model configuration is excluded.

For model settings controls, run `node tests/integration/model-settings.mjs` from `frontend/` with `PLAYWRIGHT_MODULE` and `CHROME_BIN` as described above. This uses route fixtures and performs no real provider calls. The optional Bifrost container requires its own runtime validation; these checks do not establish upstream billing, model quality or gateway internals.

For autonomous recovery, run `node test/integration/test-recovery.mjs` from `api/` after building the API. `AGENT_PYTHON` can point to an existing interpreter with the locked Agent dependencies. This runs the production API, actual Agent and native DeepAgents/LangGraph loop against a deterministic loopback model. Four scenarios cover a local JSON failure after successful image creation (expert diagnosis, correction and reuse), invalid image parameters, selecting the actual requested source from an oversized input set, and an uncertain external result without duplicate submission. It checks persisted failures, correction events and their resolution, real image bytes in verification, retained source files and visible blocking questions. It excludes inherited model credentials and uses independent temporary databases. This is a framework/contract check, not evidence of real model reasoning quality. Reports stay under ignored `api/artifacts/`.
