# Contributing

Contributions to creative workflows, canvas interactions, document extraction, error guidance, and developer documentation are welcome. Read the [English README](README.en.md), [governing license](LICENSE), and [English license translation](LICENSE.en.md) first to understand the current scope and usage terms.

## Reporting problems

Include the version, operating system, startup method, reproduction steps, expected result, and actual result. For model issues, the provider, model identifier, and error code are sufficient; do not share keys. Redact customer materials, private addresses, and conversations in screenshots.

For reports such as "still processing" or "no image," include the steps or the error from the run record. Keep public examples minimal and reproducible. Replace real business files with small samples you created yourself.

## Proposing changes

1. Describe the problem in an issue first. Small copy and link corrections may be submitted directly.
2. Work on your own branch and keep the change focused. Keep personal aesthetic preferences, fixed business subjects, and model account settings out of general behavior.
3. Add tests that demonstrate behavior changes. For documentation-only changes, check links and illustrations.
4. Run the API, Agent, and frontend checks appropriate to the change. Report results and unverified areas in the pull request.
5. Explain the user-visible behavior, its reason, and any migration effects.

The source runtime requires **Node.js 24+ and Python 3.11+**. Follow the [configuration and startup guide](docs/configuration.en.md). In each of `api/` and `frontend/`, run:

```sh
npm test
npm run build
```

From `agent/`, using its virtual environment, run:

```sh
python -m unittest discover -s tests
```

The API's `npm run test:business` uses a separate database, temporary files, and local model substitutes. See the [integration test guide](api/test/integration/README.md). Real model calls may incur charges and are not a prerequisite for ordinary contributions. A substitute verifies the local flow, not real model quality or account access.

Integration scripts use an explicit publication allowlist. Only reviewed scripts using synthetic verification data are included by default. When adding a script, review fixed task identifiers, file names, and copy, and update the root and API ignore rules. Do not add personal live-test scripts directly.

## Before submitting

- Exclude `.env`, keys, logs, databases, uploaded materials, and generated outputs.
- Use dependency lockfiles. Exclude `node_modules`, virtual environments, and build output.
- Exclude customer-specific Skills, unlicensed prompt collections, internal documents, and system fonts.
- Keep default rules suitable for general tasks. The user decides material count, subject, and visual style.
- Retain licenses, copyright, and source notices when reusing third-party code.
- Keep system interface text bilingual. Do not translate user-authored names, history, documents, or editable resource bodies as a side effect of changing the interface language.

Contributors retain copyright in their contributions and must have the right to provide submitted material under the project license. Contributing does not automatically authorize maintainers to grant commercial sublicenses on behalf of other rights holders. If separate commercial permission is involved, confirm the relevant contribution's licensing scope explicitly. Personal noncommercial participation does not grant commercial use permission for the project.
