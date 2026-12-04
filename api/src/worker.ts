import type { AppLogger } from './logging.js';

/** Owns polling and the one in-flight execution for this API process. */
export class RunWorker {
  private timer?: NodeJS.Timeout;
  private execution?: Promise<boolean>;
  private stopping = false;
  private started = false;
  private failures = 0;
  private busy = false;
  private controller?: AbortController;

  constructor(private readonly execute: (signal: AbortSignal) => Promise<boolean>,
    private readonly logger: AppLogger, private readonly pollMs: number,
    private readonly maxBackoffMs: number, private readonly onTimeout: () => Promise<void>) {}

  get isStopping() { return this.stopping; }
  backoff() { this.busy = true; }
  processNextRun(): Promise<boolean> {
    if (this.stopping || this.execution) return Promise.resolve(false);
    const controller = new AbortController();
    this.controller = controller;
    const execution = this.execute(controller.signal).finally(() => {
      if (this.execution === execution) this.execution = undefined;
      this.controller = undefined;
    });
    this.execution = execution;
    return execution;
  }
  start() {
    if (this.started || this.stopping) return;
    this.started = true;
    this.schedule(this.pollMs);
  }
  private schedule(delay: number) {
    if (this.stopping) return;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      try {
        await this.processNextRun();
        this.failures = this.busy ? this.failures + 1 : 0;
        this.busy = false;
      } catch (error) {
        this.failures++;
        this.logger.error('worker.failed','后台执行失败，保留运行状态供核实',{error});
      } finally {
        this.schedule(Math.min(this.maxBackoffMs, this.pollMs * 2 ** Math.min(this.failures, 20)));
      }
    }, delay);
    this.timer.unref();
  }
  async stop(timeoutMs: number) {
    if (this.stopping) { await this.execution?.catch(() => {}); return; }
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    const execution = this.execution;
    if (!execution) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([execution.catch(() => {}), new Promise<void>(resolve => { timeout = setTimeout(resolve, timeoutMs); })]);
    } finally { if (timeout) clearTimeout(timeout); }
    if (this.execution) {
      this.controller?.abort();
      await this.onTimeout();
    }
    // The API request must settle and record unknown before its database closes.
    await execution.catch(() => {});
  }
}
