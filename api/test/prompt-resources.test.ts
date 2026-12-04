import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createApp} from '../src/app.js';
import {parsePromptObjects} from '../scripts/import-prompts.mjs';

const seed = JSON.parse(await readFile(new URL('../resources/prompts/catalog.json', import.meta.url), 'utf8'));
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'media-prompts-'));
  const config = {databasePath: join(dir, 'db.sqlite'), storagePath: join(dir, 'files'), workerEnabled: false};
  const app = await createApp(config);
  t.after(async () => {await app.close(); assert(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});});
  return {app, config};
}

test('pair parser preserves repeated keys, adjacent objects and exact string values', () => {
  const parsed = parsePromptObjects('{"same":"  first\\n","same":"second"} {"same":"third"}');
  assert.deepEqual(parsed.entries.map((item: any) => [item.name, item.content, item.sourceOrder, item.sourceObject, item.sourceEntry]),
    [['same', '  first\n', 1, 1, 1], ['same', 'second', 2, 1, 2], ['same', 'third', 3, 2, 1]]);
});

test('bundled entries preserve declared source bytes, contents and unique identity', async () => {
  const raw = await readFile(new URL('../resources/prompts/' + seed.source.file, import.meta.url));
  assert.equal(createHash('sha256').update(raw).digest('hex'), seed.source.sha256);
  const original = parsePromptObjects(raw.toString('utf8'));
  assert.equal(original.objectCount, seed.source.objectCount); assert.equal(original.entries.length, seed.source.entryCount); assert.equal(seed.items.length, original.entries.length);
  assert.equal(new Set(seed.items.map((item: any) => item.key)).size, seed.items.length);
  for (const item of seed.items) {
    const source = original.entries[item.sourceOrder - 1];
    assert.equal(item.name, source.name); assert.equal(item.content, source.content);
    assert.equal(item.contentHash, createHash('sha256').update(source.content).digest('hex'));
    assert(!('status' in item));
  }
  for (const name of [...new Set(seed.items.map((item: any) => item.name))]) {
    const matches = seed.items.filter((item: any) => item.name === name);
    if(matches.length<2)continue;
    assert(matches.every((item: any)=>item.group===matches[0].group));
    assert.equal(new Set(matches.map((item: any)=>item.key)).size,matches.length);
  }
});

test('prompt directory returns metadata only, grouped duplicates and functional search', async t => {
  const {app} = await fixture(t);
  const response = await app.inject({method: 'GET', url: '/api/resources/prompts'});
  assert.equal(response.statusCode, 200); const list = response.json(); assert.equal(list.total, seed.items.length);
  assert.equal(list.items.length, seed.items.length); assert.equal(list.categories.reduce((sum: number, item: any) => sum + item.count, 0), seed.items.length);
  assert(list.items.every((item: any) => !('content' in item) && !('status' in item)));
  for (const name of [...new Set(seed.items.map((item: any) => item.name))]) {
    const indexes = list.items.flatMap((item: any, index: number) => item.name === name ? [index] : []);
    assert(indexes.every((index: number,offset: number)=>index===indexes[0]+offset));
  }
  const tag=seed.items.find((item: any)=>item.tags.length)?.tags[0];assert(tag);
  const tagSearch = await app.inject({method: 'GET', url: '/api/resources/prompts?query=' + encodeURIComponent(tag)});
  const expected=seed.items.filter((item: any)=>[item.name,item.category,...item.tags].join(' ').toLocaleLowerCase().includes(tag.toLocaleLowerCase()));
  assert.deepEqual(new Set(tagSearch.json().items.map((item: any) => item.key)),new Set(expected.map((item: any)=>item.key)));
  const bodyOnlySearch = await app.inject({method: 'GET', url: '/api/resources/prompts?query=' + encodeURIComponent(seed.items[0].content)});
  assert.equal(bodyOnlySearch.json().total, 0, 'Search must use metadata, not complete bodies');
  const firstCategory=seed.items[0].category;
  const category = await app.inject({method: 'GET', url: '/api/resources/prompts?category=' + encodeURIComponent(firstCategory)});
  assert.equal(category.json().total, seed.items.filter((item: any)=>item.category===firstCategory).length); assert(category.json().items.every((item: any) => item.category === firstCategory));
});

test('detail reads each duplicate by its unique key with full original content', async t => {
  const {app} = await fixture(t);
  for (const expected of seed.items) {
    const result = await app.inject({method: 'GET', url: '/api/resources/prompts/' + expected.key});
    assert.equal(result.statusCode, 200); assert.equal(result.json().content, expected.content);
    assert.equal(result.json().contentHash, expected.contentHash);
  }
  assert.equal((await app.inject({method: 'GET', url: '/api/resources/prompts/missing'})).statusCode, 404);
});

test('directory groups categories continuously in their first source occurrence order', async t => {
  const {app} = await fixture(t);
  const list = (await app.inject({method: 'GET', url: '/api/resources/prompts'})).json();
  const expected = [...new Set([...seed.items].sort((a: any, b: any) => a.sourceOrder - b.sourceOrder)
    .map((item: any) => item.category))];
  assert.deepEqual(list.categories.map((item: any) => item.name), expected);
  const transitions = list.items.filter((item: any, index: number) => index === 0
    || list.items[index - 1].category !== item.category).map((item: any) => item.category);
  assert.deepEqual(transitions, expected, 'Each category must occupy one continuous block');
});

test('restart inserts missing seeds without overwriting existing prompt content', async t => {
  const {app, config} = await fixture(t); await app.close();
  const changed = {...seed.items[0], content: 'User-maintained body'};
  changed.contentHash = createHash('sha256').update(changed.content).digest('hex');
  const db = new DatabaseSync(config.databasePath);
  db.prepare('UPDATE media_workflow_prompt_resources SET body=? WHERE resource_key=?').run(JSON.stringify(changed), changed.key);
  db.prepare('DELETE FROM media_workflow_prompt_resources WHERE resource_key=?').run(seed.items[1].key); db.close();
  const reopened = await createApp(config);
  try {
    assert.equal((await reopened.inject({method: 'GET', url: '/api/resources/prompts'})).json().total, seed.items.length);
    assert.equal((await reopened.inject({method: 'GET', url: '/api/resources/prompts/' + changed.key})).json().content, changed.content);
    assert.equal((await reopened.inject({method: 'GET', url: '/api/resources/prompts/' + seed.items[1].key})).json().content, seed.items[1].content);
  } finally { await reopened.close(); }
});
