import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const logContext = new AsyncLocalStorage<Record<string, unknown>>();
export interface AppLogger {
  redact?(message: string, maxLength?: number): string;
  debug(event: string, message: string, fields?: Record<string, unknown>): void;
  info(event: string, message: string, fields?: Record<string, unknown>): void;
  warn(event: string, message: string, fields?: Record<string, unknown>): void;
  error(event: string, message: string, fields?: Record<string, unknown>): void;
  close(): Promise<void>;
}
export const silentLogger: AppLogger = {
  debug() {}, info() {}, warn() {}, error() {}, async close() {}
};

type Level = 'debug' | 'info' | 'warn' | 'error';
const levels: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const secretKey = /(?:password|passwd|secret|token|authorization|api[_-]?key|cookie|credential|private[_-]?key|connectionstring|dsn)/i;
const forbiddenKey = /(?:body|prompt|response|client|content|image|payload|headers?)/i;
const allowedErrorKeys = ['name', 'message', 'code', 'stack', 'cause'] as const;
const MAX_TEXT = 4000;
export function scrubText(input: string, secrets: string[] = [], maxLength = MAX_TEXT): string {
  const longestSecret = secrets.reduce((longest, secret) => Math.max(longest, secret.length), 0);
  let value = input.slice(0, maxLength + longestSecret);
  for (const secret of secrets) if (secret) value = value.split(secret).join('[REDACTED]');
  value = value.replace(/(postgres(?:ql)?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@');
  value = value.replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@');
  value = value.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/gi, '$1?[REDACTED]');
  value = value.replace(/(\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+)\?[^\s#]+/g, '$1?[REDACTED]');
  value = value.replace(/([?&](?:token|key|secret|password|signature|authorization|access_token|api_key)=)[^&#\s]+/gi, '$1[REDACTED]');
  value = value.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+/gi, '$1 [REDACTED]');
  value = value.replace(/("(?:password|passwd|secret|token|authorization|api[_-]?key|cookie|credential|private[_-]?key|dsn)"\s*:\s*)"(?:\\.|[^"\\])*"?/gi, '$1"[REDACTED]"');
  value = value.replace(/('(?:password|passwd|secret|token|authorization|api[_-]?key|cookie|credential|private[_-]?key|dsn)'\s*:\s*)'(?:\\.|[^'\\])*'?/gi, "$1'[REDACTED]'");
  value = value.replace(/\b((?:password|passwd|secret|token|authorization|api[_-]?key|cookie|credential|private[_-]?key|dsn)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s,;}\]]+)/gi, '$1[REDACTED]');
  return value.slice(0, maxLength);
}
async function ignoreMissing(operation: Promise<unknown>) {
  try { await operation; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function safe(value: unknown, secrets: string[], depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (typeof value === 'string') return scrubText(value, secrets);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    const source = value as Error & { code?: unknown; cause?: unknown };
    const result: Record<string, unknown> = {};
    for (const key of allowedErrorKeys) if (source[key] !== undefined) result[key] = safe(source[key], secrets, depth + 1, seen);
    return result;
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if ('connectionParameters' in value || ('query' in value && 'release' in value)) return '[REDACTED]';
  if (Array.isArray(value)) return value.slice(0, 20).map(item => safe(item, secrets, depth + 1, seen));
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 40)) {
    if (forbiddenKey.test(key)) continue;
    result[key] = secretKey.test(key) ? '[REDACTED]' : safe(item, secrets, depth + 1, seen);
  }
  return result;
}
export function createLogger(options: {
  directory?: string; level?: string; maxBytes?: number; backupCount?: number;
  secrets?: string[]; console?: boolean; service?: string;
} = {}): AppLogger {
  const directory = options.directory ?? 'logs';
  const service = options.service ?? 'api';
  const threshold = levels[options.level as Level] ?? levels.info;
  const maxBytes = Number.isFinite(options.maxBytes) && (options.maxBytes ?? 0) > 0 ? Math.floor(options.maxBytes!) : 10 * 1024 * 1024;
  const backupCount = Number.isInteger(options.backupCount) && (options.backupCount ?? 0) >= 0 ? options.backupCount! : 5;
  const secrets = options.secrets ?? [];
  const file = join(directory, 'api.log');
  let pending = Promise.resolve();
  let queued = 0;
  let closed = false;
  let size: number | undefined;
  let fileFailureReported = false;
  let dropped = 0;
  async function append(line: string) {
    try {
      await mkdir(directory, { recursive: true });
      if (size === undefined) {
        try { size = (await stat(file)).size; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') size = 0; else throw error; }
      }
      const bytes = Buffer.byteLength(line);
      if (size > 0 && size + bytes > maxBytes) {
        if (backupCount > 0) {
          await ignoreMissing(unlink(`${file}.${backupCount}`));
          for (let n = backupCount - 1; n >= 1; n--) await ignoreMissing(rename(`${file}.${n}`, `${file}.${n + 1}`));
          await ignoreMissing(rename(file, `${file}.1`));
        } else await ignoreMissing(unlink(file));
        size = 0;
      }
      const handle = await open(file, 'a');
      try { await handle.writeFile(line); } finally { await handle.close(); }
      size += bytes;
      fileFailureReported = false;
    } catch (error) {
      size = undefined;
      if (!fileFailureReported) {
        fileFailureReported = true;
        process.stdout.write(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', service, event: 'logger.file.error', message: 'Log file write failed; using stdout', code: (error as NodeJS.ErrnoException).code ?? 'FILE_ERROR' }) + '\n');
      }
      if (options.console === false) process.stdout.write(line);
    }
  }
  function emit(level: Level, event: string, message: string, fields?: Record<string, unknown>) {
    if (closed || levels[level] < threshold) return;
    const context = logContext.getStore() ?? {};
    const metadata = safe({ ...context, ...fields }, secrets) as Record<string, unknown>;
    const entryService = metadata.service === 'frontend' ? 'frontend' : service;
    for (const reserved of ['timestamp', 'level', 'service', 'event', 'message']) delete metadata[reserved];
    const line = JSON.stringify({ timestamp: new Date().toISOString(), level, service: entryService, event: scrubText(event, secrets), message: scrubText(message, secrets), ...metadata }) + '\n';
    if (options.console !== false) process.stdout.write(line);
    if (queued >= 1000) {
      dropped++;
      if (dropped === 1 || dropped % 100 === 0) process.stdout.write(JSON.stringify({ timestamp: new Date().toISOString(), level: 'warn', service, event: 'logger.queue.overflow', message: 'Log file queue full', dropped }) + '\n');
      return;
    }
    queued++;
    pending = pending.then(() => append(line)).finally(() => { queued--; });
  }
  return {
    redact: (message, maxLength) => scrubText(message, secrets, maxLength),
    debug: (event, message, fields) => emit('debug', event, message, fields),
    info: (event, message, fields) => emit('info', event, message, fields),
    warn: (event, message, fields) => emit('warn', event, message, fields),
    error: (event, message, fields) => emit('error', event, message, fields),
    async close() { closed = true; await pending; }
  };
}
