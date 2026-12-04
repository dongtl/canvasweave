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
