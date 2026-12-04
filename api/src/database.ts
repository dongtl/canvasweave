import { DatabaseSync } from 'node:sqlite';

export type Row = Record<string, any>;
export interface Db {
  table(name: string): string;
  one(sql: string, args?: unknown[]): Promise<Row | undefined>;
  many(sql: string, args?: unknown[]): Promise<Row[]>;
  exec(sql: string, args?: unknown[]): Promise<number>;
  transaction<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
function quoteTable(name: string) {
  if (!/^media_workflow_[a-z_]+$/.test(name)) throw new Error('Invalid application table name');
  return `"${name}"`;
}

export class SQLiteDb implements Db {
  private db: DatabaseSync;
  private lock: Promise<void> = Promise.resolve();
  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  }
  table(name: string) { return quoteTable(name); }
  private async serialize<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const preceding = this.lock;
    this.lock = new Promise<void>(resolve => { release = resolve; });
    await preceding;
    try { return await fn(); } finally { release(); }
  }
  async one(sql: string, args: unknown[] = []) { return this.serialize(() => this.db.prepare(sql).get(...args as any[]) as Row | undefined); }
  async many(sql: string, args: unknown[] = []) { return this.serialize(() => this.db.prepare(sql).all(...args as any[]) as Row[]); }
  async exec(sql: string, args: unknown[] = []) { return this.serialize(() => Number(this.db.prepare(sql).run(...args as any[]).changes)); }
  async transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const tx: Db = {
        table: name => this.table(name),
        one: async (sql, args = []) => this.db.prepare(sql).get(...args as any[]) as Row | undefined,
        many: async (sql, args = []) => this.db.prepare(sql).all(...args as any[]) as Row[],
        exec: async (sql, args = []) => Number(this.db.prepare(sql).run(...args as any[]).changes),
        transaction: async () => { throw new Error('Nested transactions are unsupported'); },
        close: async () => { throw new Error('Transaction cannot close database'); }
      };
      this.db.exec('BEGIN IMMEDIATE');
      try { const result = await fn(tx); this.db.exec('COMMIT'); return result; }
      catch (error) { this.db.exec('ROLLBACK'); throw error; }
    });
  }
  async close() { await this.serialize(() => this.db.close()); }
}
