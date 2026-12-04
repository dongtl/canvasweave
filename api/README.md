# CanvasWeave API

The local service manages projects, canvas revisions, assets, execution, conversation events and resources. The Agent accesses shared state through internal HTTP. Model keys stay on the backend.

## Development

Use Node.js 24+. Run `npm ci`, then `npm run dev` here. The default address is `http://127.0.0.1:8000`. Copy `.env.example` to `.env` only if it does not exist, then configure ports, storage and the Agent address.

Run `npm test`, `npm run build` or `npm run test:business`. Shared contracts are in `src/contracts.ts`.

## Data and language

Defaults are `data/development.sqlite` and `data/files/`. Migrations are managed locally; no external database or object storage is required. Keep runtime data, real environment files and logs out of commits.

New chat requests capture their `locale`. Manual runs capture `Accept-Language`; retries and related work retain the original language. Stored user content is preserved.

`/health` checks the process. `/ready` checks dependencies without a model call. Server deployments require matching internal tokens on API and Agent; these do not replace public user authentication.

See the [overview](../README.en.md), [configuration](../docs/configuration.en.md) and [integration guide](test/integration/README.md).
