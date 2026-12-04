import {Agent, request, type Dispatcher} from 'undici';

export interface AgentExecutionResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  json(): Promise<unknown>;
  close(): void;
}

/** App-owned transport for one-shot execution POSTs, including their response bodies. */
export class AgentExecutionClient {
  private readonly dispatcher = new Agent();
  private readonly releases = new Set<() => void>();

  constructor(private readonly timeoutMs: number) {}

  async execute(url: URL, options: {headers: Record<string, string>; body: string; signal: AbortSignal}): Promise<AgentExecutionResponse> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('Agent execution deadline exceeded', 'TimeoutError')), this.timeoutMs);
    timer.unref();
    let body: Dispatcher.ResponseData['body'] | undefined;
    const release = () => {
      clearTimeout(timer);
      this.releases.delete(release);
      if (body && !body.readableEnded) body.destroy();
    };
    this.releases.add(release);
    try {
      // Native fetch sets its own five-minute parser timeouts. Configure these
      // on the actual request, not just on the Agent's connection defaults.
      const response = await request(url, {
        dispatcher: this.dispatcher, method: 'POST', headers: options.headers, body: options.body,
        headersTimeout: this.timeoutMs, bodyTimeout: this.timeoutMs, idempotent: false,
        signal: AbortSignal.any([options.signal, deadline.signal]),
      });
      body = response.body;
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) headers.append(name, item);
        else if (value !== undefined) headers.set(name, value);
      }
      return {
        status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300, headers,
        json: async () => { try { return await response.body.json(); } finally { release(); } },
        close: release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async close(): Promise<void> {
    for (const release of this.releases) release();
    await this.dispatcher.destroy();
  }
}
