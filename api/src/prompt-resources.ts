import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {Db, Row} from './database.js';

export interface PromptMetadata {
  key: string;
  name: string;
  category: string;
  tags: string[];
  source: string;
  sourceFile: string;
  sourceHash: string;
  sourceOrder: number;
  sourceObject: number;
  sourceEntry: number;
  group: string;
  contentHash: string;
}
export interface PromptResource extends PromptMetadata { content: string }

// Explicit projection prevents prompt bodies or future private fields leaking into discovery.
function metadata(item: PromptResource): PromptMetadata {
  return {key: item.key, name: item.name, category: item.category, tags: item.tags,
    source: item.source, sourceFile: item.sourceFile, sourceHash: item.sourceHash,
    sourceOrder: item.sourceOrder, sourceObject: item.sourceObject, sourceEntry: item.sourceEntry,
    group: item.group, contentHash: item.contentHash};
}
function fromRow(row: Row): PromptResource {
  const item = JSON.parse(row.body) as PromptResource;
  return {...metadata(item), key: row.resource_key, content: item.content};
}
function validatedSeed(value: unknown): PromptResource[] {
  const seed = value as {schemaVersion?: number; items?: PromptResource[]};
  if (seed?.schemaVersion !== 1 || !Array.isArray(seed.items)) throw new Error('Invalid prompt resource seed');
  const keys = new Set<string>();
  return seed.items.map(item => {
    if (!item || ['key', 'name', 'category', 'source', 'sourceFile', 'sourceHash', 'group', 'contentHash']
      .some(key => typeof item[key as keyof PromptResource] !== 'string' || !item[key as keyof PromptResource])
      || typeof item.content !== 'string' || !Array.isArray(item.tags) || item.tags.some(tag => typeof tag !== 'string' || !tag)
      || [item.sourceOrder, item.sourceObject, item.sourceEntry].some(order => !Number.isSafeInteger(order) || order < 1)
      || keys.has(item.key) || createHash('sha256').update(item.content).digest('hex') !== item.contentHash) {
      throw new Error('Invalid prompt resource seed entry');
    }
    keys.add(item.key);
    return {...metadata(item), content: item.content};
  });
}

/** Normal startup inserts missing keys only. User-maintained records are never overwritten. */
export async function seedPromptResources(db: Db) {
  const seed = validatedSeed(JSON.parse(await readFile(new URL('../resources/prompts/catalog.json', import.meta.url), 'utf8')));
  await db.transaction(async tx => {
    for (const item of seed) {
      await tx.exec(`INSERT INTO ${tx.table('media_workflow_prompt_resources')}(resource_key,body) VALUES(?,?) ON CONFLICT(resource_key) DO NOTHING`,
        [item.key, JSON.stringify(item)]);
    }
  });
}

export async function listPromptResources(db: Db, query = '', category = '') {
  const all = (await db.many(`SELECT resource_key,body FROM ${db.table('media_workflow_prompt_resources')} ORDER BY resource_key`)).map(fromRow);
  const groupOrder = new Map<string, number>(), categoryOrder = new Map<string, number>(), counts = new Map<string, number>();
  for (const item of all) {
    groupOrder.set(item.group, Math.min(groupOrder.get(item.group) ?? item.sourceOrder, item.sourceOrder));
    categoryOrder.set(item.category, Math.min(categoryOrder.get(item.category) ?? item.sourceOrder, item.sourceOrder));
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  const compareCategory = (a: string, b: string) => categoryOrder.get(a)! - categoryOrder.get(b)! || a.localeCompare(b);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const items = all.filter(item => {
    const searchable = [item.name, item.category, ...item.tags].join(' ').toLocaleLowerCase();
    return (!category || item.category === category) && terms.every(term => searchable.includes(term));
  }).sort((a, b) => compareCategory(a.category, b.category)
    || groupOrder.get(a.group)! - groupOrder.get(b.group)! || a.sourceOrder - b.sourceOrder || a.key.localeCompare(b.key))
    .map(metadata);
  return {items, total: items.length, categories: [...counts].sort(([a], [b]) => compareCategory(a, b))
    .map(([name, count]) => ({name, count}))};
}

export async function getPromptResource(db: Db, key: string): Promise<PromptResource | undefined> {
  const row = await db.one(`SELECT resource_key,body FROM ${db.table('media_workflow_prompt_resources')} WHERE resource_key=?`, [key]);
  return row ? fromRow(row) : undefined;
}
