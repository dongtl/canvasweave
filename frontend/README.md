# CanvasWeave Frontend

React, TypeScript, Vite and FlowGram provide project chat, a canvas, image actions, source evidence, versions, task history and resource settings. The interface displays **AI Media**.

## Development

Use Node.js 24+. Run `npm ci`, then `npm run dev`, and open `http://127.0.0.1:5173`. The proxy sends `/api` to `http://127.0.0.1:8000`; set `API_PROXY_TARGET` to change it.

Run `npm test` and `npm run build`. Docker serves the app with Nginx and proxies API requests.

## Language

The first visit uses the browser language: Chinese variants select Simplified Chinese; other languages select English. The header language selector remembers an explicit choice.

Switching updates system labels without reloading. The current project, selection, operation drafts and submitted requests retain their state. Project names, prompts, materials, resource bodies and past messages keep their original text.

Model keys do not belong in the browser. Demonstration artwork, test responses, source evidence and real results should be distinguished. Task-specific style and subject choices belong to the user.

See the [overview](../README.en.md), [canvas guide](../docs/usage.en.md) and [third-party source notices](THIRD_PARTY.md).
