import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../../node_modules/vite/dist/node/index.js';
import { createApp } from '../../../api/dist/app.js';

// Real UI and API, temporary database, no worker or external model calls.
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const agentRoot = join(sourceRoot, 'agent');
const python = process.env.UX_TEST_PYTHON ?? join(agentRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const definitions = JSON.parse(execFileSync(python, ['-c',
  'import json; from agent.node_definitions import list_definitions; print(json.dumps(list_definitions()))'],
  { cwd: agentRoot, encoding: 'utf8' }));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const folder = await mkdtemp(join(tmpdir(), 'prompt-ux-'));
const artifacts = join(sourceRoot, 'frontend/artifacts');
let app, vite, browser, page;
let unexpectedCalls = 0;
const errors = [];
const detailRequests = [];
const catalog = createHttpServer((req, res) => {
  let response;
  if (req.method === 'GET' && req.url === '/v1/node-definitions') response = { definitions };
  else if (req.method === 'GET' && req.url === '/v1/agent-resources') response = { skills: [{ id: 'offline-skill', name: '离线测试技能', description: '保留 Skill 入口', content: '# 方法', version: 'v1', files: [] }] };
  else { unexpectedCalls++; res.writeHead(500); res.end('No Agent execution allowed'); return; }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response));
});

try {
  await mkdir(artifacts, { recursive: true });
  await new Promise(resolve => catalog.listen(0, '127.0.0.1', resolve));
  app = await createApp({ databasePath: join(folder, 'db.sqlite'), storagePath: join(folder, 'files'), workerEnabled: false,
    internalToken: 'prompt-test-only', agentUrl: `http://127.0.0.1:${catalog.address().port}` });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  vite = await createServer({ configFile: join(sourceRoot, 'frontend/vite.config.ts'), root: join(sourceRoot, 'frontend'),
    cacheDir: join(folder, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': address } } });
  await vite.listen();
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  page = await browser.newPage({locale:'zh-CN', viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/resources/prompts/')) detailRequests.push(path);
  });
  await page.goto(vite.resolvedUrls.local[0]);
  await page.getByRole('button', { name: '创建第一个项目' }).click();
  await page.getByLabel('项目名称',{exact:true}).fill('测试提示词库');
  await page.getByLabel('这次想制作什么？').fill('本地提示词库交互检查，不运行模型');
  await page.getByRole('dialog').getByRole('button', { name: '创建项目', exact: true }).click();
  await page.getByTestId('flowgram-canvas').waitFor();
  const task = (await (await fetch(address + '/api/tasks')).json()).tasks[0];
  const snapshot = async () => (await fetch(address + `/api/tasks/${task.id}`)).json();

  await page.getByRole('button', { name: '添加操作', exact: true }).first().click();
  const picker = page.getByRole('dialog');
  await picker.getByRole('button', { name: '高级流程', exact: true }).click();
  await picker.getByLabel('搜索操作').fill('image.generate');
  await picker.getByRole('button', { name: '下一步：确认素材与要求', exact: true }).click();
  await picker.getByRole('button', { name: '只添加操作', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const imageNode = (await snapshot()).task.graph.nodes.find(node => node.type === 'image.generate');
  assert(imageNode);

  await page.getByRole('button', { name: '资源库', exact: true }).click();
  await page.getByText('57 条提示词', { exact: true }).waitFor();
  assert.equal(detailRequests.length, 0, 'Opening the list must not load any prompt body');
  await page.getByLabel('搜索提示词').fill('丁达尔光');
  await page.getByText('2 条提示词', { exact: true }).waitFor();
  assert.equal(await page.locator('.prompt-index-item').count(), 2, 'Same-name originals remain separate');
  assert.equal(detailRequests.length, 0);
  const listing = await (await fetch(address + '/api/resources/prompts?query=' + encodeURIComponent('丁达尔光'))).json();
  const selected = listing.items[0];
  const original = await (await fetch(address + '/api/resources/prompts/' + selected.key)).json();
  await page.locator('.prompt-open').first().click();
  await page.getByLabel('当前任务提示词正文').waitFor();
  assert.equal(await page.getByLabel('当前任务提示词正文').inputValue(), original.content, 'Detail preserves the complete original');
  assert.equal(detailRequests.length, 1, 'Selecting one item reads only one body');
  const edited = original.content + '\n\n当前任务：保留真实标识和选择的素材。';
  await page.getByLabel('当前任务提示词正文').fill(edited);
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
  await page.getByText('离线测试技能', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '提示词', exact: true }).click();
  assert.equal(await page.getByLabel('当前任务提示词正文').inputValue(), edited, 'Switching resource tabs preserves the task copy');
  await page.getByText('2 条提示词', { exact: true }).waitFor();
  await page.getByLabel('提示词连接目标').selectOption(imageNode.id);
  await page.screenshot({ path: join(artifacts, 'prompt-library-desktop.png'), fullPage: true });
  await page.getByRole('button', { name: '加入画布', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const saved = await snapshot();
  const promptNode = saved.task.graph.nodes.find(node => node.data.promptResource?.key === selected.key);
  assert(promptNode);
  assert.equal(promptNode.type, 'text.template');
  assert.equal(promptNode.data.config.template, edited);
  assert.deepEqual(promptNode.data.promptResource, { key: selected.key, name: selected.name, contentHash: selected.contentHash });
  assert.deepEqual(saved.task.graph.nodes.find(node => node.id === imageNode.id).data.inputsValues.prompt, { type: 'ref', content: [promptNode.id, 'text'] });
  assert.deepEqual(saved.task.graph.nodes.find(node => node.id === imageNode.id).data.inputsValues.images, imageNode.data.inputsValues.images);
  assert(saved.task.graph.edges.some(edge => edge.sourceNodeID === promptNode.id && edge.targetNodeID === imageNode.id));
  assert.equal(saved.runs.length, 0, 'Adding/binding a prompt never starts a run');
  assert.equal((await (await fetch(address + '/api/resources/prompts/' + selected.key)).json()).content, original.content);

  await page.getByLabel('向助手描述要求').fill('保留我正在填写的需求。');
  await page.getByRole('button', { name: '资源库', exact: true }).click();
  await page.getByText('57 条提示词', { exact: true }).waitFor();
  const firstIndex = (await (await fetch(address + '/api/resources/prompts')).json()).items[0];
  const citedBody = (await (await fetch(address + '/api/resources/prompts/' + firstIndex.key)).json()).content;
  const beforeCite = detailRequests.length;
  await page.locator('.prompt-index-item').first().getByRole('button', { name: '引用到对话', exact: true }).click();
  const chat = await page.getByLabel('向助手描述要求').inputValue();
  assert(chat.startsWith('保留我正在填写的需求。'));
  assert(chat.includes('key: ' + firstIndex.key));
  assert(chat.includes(firstIndex.name));
  assert(!chat.includes(citedBody));
  assert.equal(detailRequests.length, beforeCite, 'Citing an index must not read its body');
  assert.equal((await snapshot()).runs.length, 0, 'Citing does not automatically send or execute');

  await page.route('**/api/resources/prompts?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'OFFLINE', message: '提示词暂时不可用' } }) }));
  await page.getByRole('button', { name: '资源库', exact: true }).click();
  await page.getByRole('button', { name: '重试提示词列表' }).waitFor();
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
  await page.getByText('离线测试技能', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '工作流', exact: true }).click();
  await page.getByText('整理好的工作流可以保存到这里，后续任务直接加载并微调。', { exact: true }).waitFor();
  await page.unroute('**/api/resources/prompts?*');
  await page.getByRole('tab', { name: '提示词', exact: true }).click();
  await page.getByText('57 条提示词', { exact: true }).waitFor();
  await page.getByLabel('提示词功能分类').selectOption('元素移除');
  await page.waitForResponse(response => response.url().includes('/api/resources/prompts?') && decodeURIComponent(response.url()).includes('元素移除'));
  await page.locator('.prompt-open').first().click();
  await page.getByLabel('当前任务提示词正文').waitFor();
  await page.setViewportSize({ width: 600, height: 950 });
  await page.screenshot({ path: join(artifacts, 'prompt-library-narrow.png'), fullPage: true });
  const overflow = await page.getByRole('dialog').evaluate(element => element.scrollWidth > element.clientWidth + 2);
  assert.equal(overflow, false, 'The resource modal must fit narrow screens');
  assert.deepEqual(errors, []);
  assert.equal(unexpectedCalls, 0);
  console.log('PASS: metadata-only discovery, duplicate preservation, exact one-body reads, local editing, tab draft retention, graph binding, source isolation, index-only citation, no runs, independent resource failures and responsive layout.');
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: join(artifacts, 'prompt-library-failure.png'), fullPage: true });
  throw error;
} finally {
  await browser?.close();
  await vite?.close();
  await app?.close();
  await new Promise(resolve => catalog.close(resolve));
  assert(resolve(folder).startsWith(resolve(tmpdir()) + sep));
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
