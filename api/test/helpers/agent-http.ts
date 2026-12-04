import type {TestContext} from 'node:test';
import {AgentExecutionClient} from '../../src/agent-http.js';

/** Keep business-boundary fixtures shared across short control and long execution HTTP. */
export function mockAgentHttp(t: TestContext, handler: (url: URL, options: RequestInit) => Promise<Response>) {
  t.mock.method(globalThis, 'fetch', handler);
  t.mock.method(AgentExecutionClient.prototype, 'execute', async (url, options) => {
    const response = await handler(url, {...options, method: 'POST'});
    return {status: response.status, ok: response.ok, headers: response.headers,
      json: () => response.json(), close: () => { void response.body?.cancel().catch(() => {}); }};
  });
}
