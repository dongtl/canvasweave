import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../../../frontend/node_modules/vite/dist/node/index.js';
import { createApp } from '../../dist/app.js';

// Finite browser regression using temporary SQLite and the actual FlowGram UI.
// No real Agent, model, PostgreSQL, OSS or application environment is started.
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const agentRoot = join(sourceRoot, 'agent');
const python = process.env.UX_TEST_PYTHON ?? join(agentRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const definitions = JSON.parse(execFileSync(python, ['-c',
  // Explicit public model family selects verified static constraints without reading env.
  'import json; from agent.node_definitions import list_definitions; print(json.dumps(list_definitions("doubao-seedream-5-0-lite-260128")))'],
  { cwd: agentRoot, encoding: 'utf8' }));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const folder = await mkdtemp(join(tmpdir(), 'media-ux-'));
const artifacts = join(sourceRoot, 'api/artifacts');
let app, vite, browser, page;
let unexpectedCalls = 0;
const pageErrors = [];
const renderWarnings = [];
const consoleErrors = [];
const syncErrors = [];
let resourceVersion = 0;
const resourceWrites = [];
const resources = { instructions: [], roles: [], skills: [{
  id: 'legacy-no-files', name: '旧版无附件技能', description: '兼容旧记录', content: '# 旧技能', version: 'legacy-v1'
}] };
const catalog = createHttpServer(async (req, res) => {
  if (req.url === '/v1/agent-resources' && ['GET', 'PUT'].includes(req.method)) {
    if (req.method === 'PUT') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      resourceWrites.push(body);
      for (const change of [...(body.skills ?? []), ...(body.deleteSkills ?? [])]) {
        const current = resources.skills.find(skill => skill.id === change.id);
        if (current && current.version !== (change.expectedVersion ?? change.version)) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: '资源版本已变化，请重新加载。' })); return;
        }
      }
      for (const change of body.skills ?? []) {
        resources.skills = resources.skills.filter(skill => skill.id !== change.id);
        resources.skills.push({ ...change, version: `fixture-v${++resourceVersion}` });
      }
      for (const change of body.deleteSkills ?? []) resources.skills = resources.skills.filter(skill => skill.id !== change.id);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(resources)); return;
  }
  if (req.method === 'GET' && req.url === '/v1/node-definitions') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ definitions }));
  } else {
    unexpectedCalls++;
    res.writeHead(500); res.end('This test forbids Agent execution');
  }
});

async function waitFor(check, label) {
  const deadline = Date.now() + 10000;
  do {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 75));
  } while (Date.now() < deadline);
  assert.fail(label);
}

async function openLegacyRuns(navigation=page.getByRole('navigation',{name:'主导航'})) {
  await navigation.getByRole('button',{name:'任务记录',exact:true}).click();
  await page.getByRole('button',{name:'查看历史执行记录',exact:true}).click();
}

async function openCollaboration() {
  const details=page.locator('details.collaboration-details');
  await details.waitFor();
  if(await details.getAttribute('open')===null)await details.locator(':scope > summary').click();
}

async function checkCollectionEditor(page, address, task, snapshot) {
  const id = 'typed-collection-fixture';
  const saveGraph = async (operations) => {
    const { task: current } = await snapshot();
    const response = await fetch(address + `/api/tasks/${task.id}/graph`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.revision, operations })
    });
    assert.equal(response.status, 200, await response.text());
  };
  await saveGraph([{ type: 'add_node', node: {
    id, type: 'tool.array.pick', definitionVersion: 1, position: { x: 200, y: 120 },
    data: { label: '组合来源类型检查', inputsValues: { index: { type: 'constant', content: 0 } } }
  } }]);
  const card = page.locator(`.flow-node[data-node-id="${id}"]`);
  await card.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog').filter({ hasText: '组合来源类型检查 · 参数与结果' });
  const binding = settings.locator('.schema-field').filter({ hasText: '数组' });
  await binding.getByLabel('输入方式', { exact: true }).selectOption('collection');
  const values = [42, true, { detail: [false, 7] }, '42', null];
  const members = binding.locator('.collection-member textarea');
  for (const [index, value] of values.entries()) {
    await binding.getByRole('button', { name: '添加固定值', exact: true }).click();
    await members.nth(index).fill(JSON.stringify(value));
  }
  const url = `/api/tasks/${task.id}/graph`;
  const saved = page.waitForResponse(response => response.url().endsWith(url) && response.request().method() === 'PATCH');
  await settings.getByRole('button', { name: '保存设置', exact: true }).click();
  const request = (await saved).request().postDataJSON();
  const expected = { type: 'collection', content: values.map(content => ({ type: 'constant', content })) };
  assert.deepEqual(request.operations.find(operation => operation.type === 'bind_input' && operation.inputName === 'items')?.value, expected);
  await settings.waitFor({ state: 'hidden' });
  assert.deepEqual((await snapshot()).task.graph.nodes.find(node => node.id === id).data.inputsValues.items, expected);
  await card.getByRole('button', { name: '设置', exact: true }).click();
  for (const [index, value] of values.entries()) assert.deepEqual(JSON.parse(await members.nth(index).inputValue()), value);
  await members.first().fill('{');
  await settings.getByRole('button', { name: '保存设置', exact: true }).click();
  assert.equal(await members.first().evaluate(input => input.validity.valid), false);
  assert.deepEqual((await snapshot()).task.graph.nodes.find(node => node.id === id).data.inputsValues.items, expected);

  const removeFirst = binding.getByRole('button', { name: '移除第 1 个来源', exact: true });
  const save = settings.getByRole('button', { name: '保存设置', exact: true });
  const assertSaved = async contents => {
    await save.click();
    await settings.waitFor({ state: 'hidden' });
    assert.deepEqual((await snapshot()).task.graph.nodes.find(node => node.id === id).data.inputsValues.items, {
      type: 'collection', content: contents.map(content => ({ type: 'constant', content }))
    });
    await card.getByRole('button', { name: '设置', exact: true }).click();
    assert.equal(await members.count(), contents.length);
    for (const [index, content] of contents.entries()) assert.deepEqual(JSON.parse(await members.nth(index).inputValue()), content);
  };
  await removeFirst.click();
  assert.equal(await members.first().inputValue(), 'true', 'The next editor must not inherit the removed editor’s draft');
  assert.equal(await members.first().evaluate(input => input.validity.valid), true);
  await assertSaved(values.slice(1));

  // Equal saved values can have different local drafts.
  for (let index = 0; index < 2; index++) {
    await binding.getByRole('button', { name: '添加固定值', exact: true }).click();
    await members.last().fill('true');
  }
  await members.first().fill('{');
  await members.last().fill('[');
  await removeFirst.click();
  assert.deepEqual(JSON.parse(await members.first().inputValue()), values[2]);
  assert.equal(await members.nth(3).inputValue(), 'true');
  assert.equal(await members.last().inputValue(), '[', 'The surviving duplicate must retain its own invalid draft');
  assert.equal(await members.last().evaluate(input => input.validity.valid), false);
  const beforeBlockedSave = (await snapshot()).task.revision;
  await save.click();
  assert.equal(await settings.isVisible(), true);
  assert.equal((await snapshot()).task.revision, beforeBlockedSave);
  await members.last().fill('true');
  await assertSaved([...values.slice(2), true, true]);
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await saveGraph([{ type: 'remove_node', id }]);
  await card.waitFor({ state: 'detached' });
  console.log('PASS: collection editor preserves JSON types and each surviving row’s draft through remove, save and reopen');
}

try {
  await new Promise(resolve => catalog.listen(0, '127.0.0.1', resolve));
  app = await createApp({ databasePath: join(folder, 'db.sqlite'),
    storagePath: join(folder, 'files'), workerEnabled: false,
    internalToken: 'ux-test-only', agentUrl: `http://127.0.0.1:${catalog.address().port}` });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  await app.startWorker();
  vite = await createServer({ configFile: resolve(sourceRoot, 'frontend/vite.config.ts'),cacheDir:join(folder,'vite-cache'),
    root: resolve(sourceRoot, 'frontend'), server: { host: '127.0.0.1', port: 0, proxy: { '/api': address } } });
  await vite.listen();
  browser = await chromium.launch({ headless: true,
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  page = await browser.newPage({ locale:'zh-CN', viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
  page.on('console', async message => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0,2000));
    if (message.type() === 'error' && message.text().startsWith('Warning:')) renderWarnings.push(message.text());
    if (message.text().startsWith('fromJSON error')) {
      syncErrors.push(message.text());
      const detail = await Promise.all(message.args().map(argument => argument.evaluate(value => value?.stack ?? String(value))));
      consoleErrors.push(detail.join('\n'));
    }
  });
  page.on('dialog', dialog => dialog.accept());
  await page.goto(vite.resolvedUrls.local[0]);
  await page.getByRole('button', { name: '创建第一个项目' }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('本地交互检查');
  await page.getByLabel('这次想制作什么？').fill('本地交互检查，不运行模型');
  await page.getByRole('dialog').getByRole('button', { name: /^创建项目$/ }).click();
  await page.getByTestId('flowgram-canvas').waitFor();
  const task = (await (await fetch(address + '/api/tasks')).json()).tasks[0];
  const snapshot = async () => (await fetch(address + `/api/tasks/${task.id}`)).json();
  assert.equal(new URL(page.url()).searchParams.get('task'), task.id, 'Current task must have a durable URL');

  await checkCollectionEditor(page, address, task, snapshot);

  const uploadResponse = page.waitForResponse(response => response.url().endsWith(`/api/tasks/${task.id}/uploads`));
  await page.locator('input[type="file"]').setInputFiles({ name: 'local-reference.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64') });
  assert.equal((await uploadResponse).status(), 200);
  await page.locator('.flow-node').nth(1).waitFor();
  let current = await snapshot();
  assert.equal(current.assets.length, 1);
  assert.equal(current.runs.length, 0, 'Upload must not schedule parsing, planning or generation');
  assert.equal(current.task.graph.nodes.length, 2);
  const originalCanvas = await page.getByTestId('flowgram-canvas').elementHandle();
  await page.getByLabel('向助手描述要求', { exact: true }).fill('切换页面仍保留的草稿');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目素材', exact: true }).click();
  await page.getByRole('heading', { name: '项目素材', exact: true }).waitFor();
  assert.equal(await page.locator('.asset-row').count(), 1);
  assert.match(await page.locator('.asset-detail').innerText(), /local-reference.png/);
  assert.equal(await page.locator('.asset-detail').getByRole('link', { name: '下载文件' }).getAttribute('href'), current.assets[0].url);
  await page.getByRole('button', { name: '预览与修改', exact: true }).click();
  const sourceViewer = page.getByRole('dialog');
  assert.equal(await sourceViewer.getByLabel('图片版本', { exact: true }).count(), 0, 'Uploaded originals are independent assets, not generated versions');
  await sourceViewer.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByLabel('搜索项目素材', { exact: true }).fill('不存在的素材');
  await page.getByRole('heading', { name: '没有匹配的素材' }).waitFor();
  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  assert.equal(await page.locator('.asset-row').count(), 1);
  await openLegacyRuns();
  await page.getByRole('heading', { name: '还没有运行记录' }).waitFor();
  await page.getByRole('button', { name: '画布工作台', exact: true }).click();
  assert.equal(await originalCanvas.evaluate(node => node.isConnected), true, 'Project navigation must retain the mounted canvas');
  assert.equal(await page.getByLabel('向助手描述要求', { exact: true }).inputValue(), '切换页面仍保留的草稿');
  assert.equal((await snapshot()).runs.length, 0, 'Browsing project assets and records must not schedule work');
  await originalCanvas.dispose();
  // Delayed catalog hydration rebuilds the FlowGram Provider after the task graph
  // is visible. Its old instance must not clear the new instance's context.
  let releaseCatalog;
  const catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
  await page.route('**/api/node-definitions', async route => {
    await catalogGate;
    await route.continue();
  });
  await page.reload();
  await page.getByTestId('flowgram-canvas').waitFor();
  await page.locator('.flow-node').nth(1).waitFor();
  const beforeCatalogNode = await page.locator('.flow-node').first().elementHandle();
  const hydratedCatalog = page.waitForResponse(response => response.url().endsWith('/api/node-definitions'));
  releaseCatalog();
  assert.equal((await hydratedCatalog).status(), 200);
  await waitFor(async () => await beforeCatalogNode.evaluate(node => !node.isConnected),
    'Catalog hydration must exercise replacement of the existing FlowGram Provider');
  await page.unroute('**/api/node-definitions');
  await beforeCatalogNode.dispose();
  assert.equal(new URL(page.url()).searchParams.get('task'), task.id);

  const extractor = current.task.graph.nodes.find(node => node.type === 'document.extract');
  const node = page.locator(`.gedit-flow-activity-node[data-node-id="${extractor.id}"]`);
  await page.getByRole('button', { name: '查看全图', exact: true }).click();
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, 'ux-workbench.png'), fullPage: true });
  await node.locator('header').click();
  await node.locator('.canvas-node-form > details > summary').click();
  const name = node.getByLabel('节点名称', { exact: true });
  await name.fill('资料解析测试');
  await name.press('End');
  await name.press('Backspace');
  assert.equal(await name.inputValue(), '资料解析测', 'Backspace in an input must edit text');
  assert.equal((await snapshot()).task.graph.nodes.length, 2, 'Typing must not delete a selected node');
  const sourceNode = current.task.graph.nodes.find(item => item.type === 'input');
  await page.locator(`.gedit-flow-activity-node[data-node-id="${sourceNode.id}"]`).getByRole('button', { name: /删除节点/ }).click();
  await waitFor(async () => (await snapshot()).task.graph.nodes.length === 1, 'Direct node deletion must persist');
  assert.equal((await snapshot()).assets.length, 1, 'Node deletion must retain source assets');
  current = await snapshot();
  assert.equal(current.task.graph.nodes[0].data.inputsValues.files, undefined,
    'One confirmation must clear the precise downstream binding and keep the downstream node');
  await page.locator(`.gedit-flow-activity-node[data-node-id="${sourceNode.id}"]`).waitFor({ state: 'detached' });
  await waitFor(async () => await node.getByLabel('输入方式', { exact: true }).inputValue() === 'constant',
    'Removing the source must refresh the downstream input binding in the canvas');
  assert.equal(await node.getByLabel('选择节点输出', { exact: true }).count(), 0);
  assert.deepEqual(await node.getByLabel('选择素材列表', { exact: true }).evaluate(select => Array.from(select.selectedOptions, option => option.value)), []);
  const addition = await fetch(address + `/api/tasks/${task.id}/graph`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: current.task.revision, operations: [{ type: 'add_node',
      node: { id: 'keyboard-fixture', type: 'input', definitionVersion: 1,
        position: { x: 40, y: 20 }, data: { label: '待运行输入', config: {}, inputsValues: {} } } }] }) });
  assert.equal(addition.status, 200);
  await page.locator('.gedit-flow-activity-node[data-node-id="keyboard-fixture"]').waitFor();
  await node.locator('header').click();
  await page.keyboard.press('Delete');
  await waitFor(async () => !(await snapshot()).task.graph.nodes.some(item => item.id === extractor.id),
    'Delete on a selected canvas node must work without opening its settings');

  // Explicit start schedules a run; the worker is disabled, so no models can run.
  await page.getByRole('button', { name: '运行流程', exact: true }).click();
  await waitFor(async () => (await snapshot()).runs.length === 1, 'Run button must explicitly queue execution');
  const run = (await snapshot()).runs[0];
  assert.equal(run.status, 'queued');
  assert.equal((await fetch(address + `/api/tasks/${task.id}`, { method: 'DELETE' })).status, 409,
    'Active work must not be silently deleted');
  await openLegacyRuns();
  await page.getByRole('button', { name: '停止本次运行', exact: true }).click();
  await waitFor(async () => (await snapshot()).runs[0].status === 'interrupted', 'Queued run must be cancellable');
  await page.getByRole('button', { name: '返回项目列表', exact: true }).click();
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor();
  await page.goBack();
  await page.getByRole('heading', { name: '运行记录', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('task'), task.id);
  assert.equal(new URL(page.url()).searchParams.get('view'), 'runs', 'Back navigation must restore the project section');
  await page.goForward();
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor();
  const secondTab = await browser.newPage({locale:'zh-CN'});
  await secondTab.goto(`${vite.resolvedUrls.local[0]}?task=${encodeURIComponent(task.id)}`);
  await secondTab.getByTestId('flowgram-canvas').waitFor();
  await page.getByRole('button', { name: /删除项目/ }).click();
  await waitFor(async () => (await (await fetch(address + '/api/tasks')).json()).tasks.length === 0,
    'Task deletion must remove it from the list');
  assert.equal((await fetch(address + `/api/tasks/${task.id}`)).status, 404);
  await secondTab.getByRole('heading', { name: '项目', exact: true }).waitFor();
  await secondTab.close();
  await page.goto(`${vite.resolvedUrls.local[0]}?task=${encodeURIComponent(task.id)}`);
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('task'), null);

  // Recover a saved image-node failure without ever executing an Agent or model.
  const recoveryResponse = await app.inject({ method: 'POST', url: '/api/tasks',
    payload: { requirement: '离线验证失败节点修复与显式重跑' } });
  assert.equal(recoveryResponse.statusCode, 200);
  const recoveryTask = recoveryResponse.json();
  const imageNodeId = 'recovery-image';
  const imageLabel = '失败生图测试';
  const imageDefinition = definitions.find(definition => definition.type === 'image.generate');
  const constraints = imageDefinition?.capabilities?.imageConstraints;
  assert.equal(constraints?.verified, true, 'Offline catalog must explicitly expose verified model constraints');
  assert(constraints.supportedSizes.length > 0 && constraints.allowCustomSize);
  const validSize = constraints.supportedSizes[0];
  const invalidSize = '512x512';
  assert(512 * 512 < constraints.minPixels, 'Fixture must violate the advertised image pixel limit');
  const imageConfig = { ...imageDefinition.defaults.config, count: 1, size: invalidSize, preserveReference: true };
  const createdImage = await app.inject({ method: 'PATCH', url: `/api/tasks/${recoveryTask.id}/graph`,
    payload: { expectedRevision: 0, operations: [{ type: 'add_node', node: {
      id: imageNodeId, type: 'image.generate', definitionVersion: imageDefinition.version,
      position: { x: 100, y: 120 }, data: { label: imageLabel, config: imageConfig,
        inputsValues: { prompt: { type: 'constant', content: '离线占位图像描述，不会调用模型' } } }
    } }] } });
  assert.equal(createdImage.statusCode, 200, createdImage.body);
  const recoverySnapshot = async () => (await app.inject({ method: 'GET', url: `/api/tasks/${recoveryTask.id}` })).json();
  async function simulateImageResult(status, size, fixture = {}) {
    const fixtureTaskId = fixture.taskId ?? recoveryTask.id;
    const response = await app.inject({ method: 'POST', url: `/api/tasks/${fixtureTaskId}/runs`,
      payload: { operation: 'execute', nodeId: imageNodeId, scope: 'node' } });
    assert.equal(response.statusCode, 200, response.body);
    const run = response.json();
    assert.equal(await app.store.claimRun(run.id), true);
    const error = fixture.error ?? (status === 'unknown' ? '图像请求结果尚未确认，请先核实。' : '生图尺寸不符合当前模型要求，请修改尺寸后重试。');
    const result = await app.inject({ method: 'POST',
      url: `/internal/tasks/${fixtureTaskId}/runs/${run.id}/node-runs`,
      headers: { 'x-internal-token': 'ux-test-only' }, payload: {
        id: `result-${run.id}`, runId: run.id, taskId: fixtureTaskId, nodeId: imageNodeId,
        nodeType: 'image.generate', definitionVersion: imageDefinition.version, status,
        inputs: { prompt: fixture.prompt ?? '离线占位图像描述，不会调用模型' },
        config: { ...imageConfig, size }, error, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString()
      } });
    assert.equal(result.statusCode, 200, result.body);
    await app.store.finishRun(run.id, status, error);
    return run;
  }
  await simulateImageResult('failed', invalidSize);
  await page.goto(`${vite.resolvedUrls.local[0]}?task=${encodeURIComponent(recoveryTask.id)}`);
  const failureBanner = page.locator('.run-error');
  await failureBanner.getByText(`节点：${imageLabel}`, { exact: true }).waitFor();
  assert.equal(await failureBanner.getByRole('button', { name: '重新运行此节点', exact: true }).count(), 1);
  await page.screenshot({ path: join(artifacts, 'ux-node-failed.png'), fullPage: true });
  await openLegacyRuns();
  await page.getByRole('button', { name: /^失败\s*1$/ }).click();
  await page.locator('.run-detail-error').getByText('生图尺寸不符合当前模型要求，请修改尺寸后重试。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '检查节点参数', exact: true }).click();
  const imageSettings = page.getByRole('dialog').filter({ hasText: `${imageLabel} · 参数与结果` });
  await imageSettings.waitFor();
  assert.equal(await imageSettings.getByLabel('自定义图像尺寸', { exact: true }).inputValue(), invalidSize);
  const beforeRetry = (await recoverySnapshot()).runs.length;
  await imageSettings.getByRole('button', { name: '保存并重跑此节点', exact: true }).click();
  await imageSettings.getByRole('alert').filter({ hasText: /像素总数须在/ }).first().waitFor();
  assert.equal((await recoverySnapshot()).runs.length, beforeRetry, 'Invalid image dimensions must not queue a run');
  await imageSettings.getByLabel('图像尺寸预设', { exact: true }).selectOption(validSize);
  await waitFor(async () => await imageSettings.getByRole('alert').filter({ hasText: /像素总数须在/ }).count() === 0,
    'Choosing a valid size must clear the previous form validation error before resubmitting');
  assert.equal(await imageSettings.getByRole('alert').filter({ hasText: '生图尺寸不符合当前模型要求，请修改尺寸后重试。' }).count(), 1,
    'Correcting the form must retain the historical failed NodeRun error');
  await page.screenshot({ path: join(artifacts, 'ux-node-corrected.png'), fullPage: true });
  // Fixing dimensions does not waive the explicit reference requirement.
  // This synthetic fixture has no source images and intentionally tests text-only generation.
  await imageSettings.getByRole('button', { name: '保存并重跑此节点', exact: true }).click();
  await imageSettings.getByRole('alert').filter({ hasText: '请先绑定实际图片' }).waitFor();
  assert.equal((await recoverySnapshot()).runs.length, beforeRetry,
    'Missing required reference images must still prevent scheduling after the size is fixed');
  await imageSettings.getByLabel(/^保留参考外观/).selectOption('false');
  const retriedResponse = page.waitForResponse(response => response.request().method() === 'POST'
    && response.url().endsWith(`/api/tasks/${recoveryTask.id}/runs`));
  await imageSettings.getByRole('button', { name: '保存并重跑此节点', exact: true }).click();
  const acceptedRetry = await retriedResponse;
  assert.equal(acceptedRetry.status(), 200);
  const retriedRun = await acceptedRetry.json();
  assert.equal(retriedRun.nodeId, imageNodeId);
  assert.equal(retriedRun.scope, 'node', 'Recovery must rerun only the selected failed node');
  assert.equal(retriedRun.status, 'queued');
  await imageSettings.waitFor({ state: 'hidden' });
  const imageCard = page.locator(`.gedit-flow-activity-node[data-node-id="${imageNodeId}"]`);
  await waitFor(async () => (await imageCard.textContent()).includes('已排队'), 'New queued state must replace the old failure on the canvas');
  assert((await imageCard.textContent()).includes('上次失败可查看'), 'Retain the previous failure as history');
  assert.equal(await imageCard.getByRole('button', { name: `重新运行节点：${imageLabel}`, exact: true }).isDisabled(), true,
    'Queued replacement must prevent duplicate retries');
  await waitFor(async () => await failureBanner.count() === 0, 'Old failure banner must clear while its replacement is queued');
  assert.equal((await recoverySnapshot()).runs.length, beforeRetry + 1);
  assert.equal((await recoverySnapshot()).task.graph.nodes[0].data.config.size, validSize);
  await page.screenshot({ path: join(artifacts, 'ux-node-recovery.png'), fullPage: true });

  assert.equal((await app.inject({ method: 'POST', url: `/api/runs/${retriedRun.id}/cancel` })).statusCode, 200);
  await simulateImageResult('unknown', validSize);
  await page.reload();
  await failureBanner.getByText(`节点：${imageLabel}`, { exact: true }).waitFor();
  assert.equal(await failureBanner.getByRole('button', { name: '重新运行此节点', exact: true }).count(), 0,
    'Unknown paid results must not offer direct retry');
  await failureBanner.getByRole('button', { name: '定位并修改节点', exact: true }).click();
  await imageSettings.waitFor();
  assert.equal(await imageSettings.getByRole('button', { name: '保存并运行此节点', exact: true }).isDisabled(), true);
  assert.equal(await imageSettings.getByRole('button', { name: '保存并运行此节点及下游', exact: true }).isDisabled(), true);

  // Synthetic moderation failure: retain the exact resolved historical prompt
  // while allowing the user to locate its current source and edit the next run.
  const moderationResponse = await app.inject({ method: 'POST', url: '/api/tasks',
    payload: { requirement: '离线验证输入文本审核与历史提示词' } });
  assert.equal(moderationResponse.statusCode, 200);
  const moderationTask = moderationResponse.json();
  const sourceId = 'synthetic-document';
  const sourceLabel = '合成资料提取';
  const historicalPrompt = Array.from({ length: 100 }, (_, index) =>
    `合成资料第 ${index + 1} 段：桌面上的蓝色陶瓷杯、柔和自然光与简洁背景。此文本只用于离线回归，不含客户资料。`).join('\n');
  const currentPrompt = '当前已编辑的画面说明：蓝色陶瓷杯位于桌面中央，背景简洁。';
  const moderationGraph = await app.inject({ method: 'PATCH', url: `/api/tasks/${moderationTask.id}/graph`,
    payload: { expectedRevision: 0, operations: [
      { type: 'add_node', node: { id: sourceId, type: 'document.extract', definitionVersion: 1,
        position: { x: 50, y: 120 }, data: { label: sourceLabel,
          inputsValues: { files: { type: 'constant', content: [] } } } } },
      { type: 'add_node', node: { id: imageNodeId, type: 'image.generate', definitionVersion: imageDefinition.version,
        position: { x: 420, y: 120 }, data: { label: imageLabel, config: { ...imageConfig, size: validSize },
          inputsValues: { prompt: { type: 'constant', content: currentPrompt } } } } },
      { type: 'bind_input', id: imageNodeId, inputName: 'prompt', value: { type: 'ref', content: [sourceId, 'text'] } }
    ] } });
  assert.equal(moderationGraph.statusCode, 200, moderationGraph.body);
  await simulateImageResult('failed', validSize, { taskId: moderationTask.id, prompt: historicalPrompt,
    error: 'InputTextSensitiveContentDetected: input text was rejected by content review.' });
  await page.goto(`${vite.resolvedUrls.local[0]}?task=${encodeURIComponent(moderationTask.id)}`);
  await failureBanner.getByText(`节点：${imageLabel}`, { exact: true }).waitFor();
  assert.match(await failureBanner.textContent(), /输入文本.*审核/,
    'Moderation failure must identify the rejected input text');
  await failureBanner.getByRole('button', { name: '定位并修改节点', exact: true }).click();
  await imageSettings.waitFor();
  const historicalPromptView = imageSettings.getByLabel('本次已解析提示词', { exact: true });
  await imageSettings.getByRole('button', { name: '展开完整提示词', exact: true }).click();
  assert.equal(await historicalPromptView.textContent(), historicalPrompt);
  await imageSettings.getByRole('button', { name: `定位提示词来源：${sourceLabel}`, exact: true }).click();
  await page.locator(`.flow-node[data-node-id="${sourceId}"].referenced`).waitFor();

  // Return to the image settings, edit only the future prompt, and save it.
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '查看全图', exact: true }).click();
  await imageCard.getByRole('button', { name: '设置', exact: true }).click();
  await imageSettings.waitFor();
  const promptBinding = imageSettings.locator('.bound-input').first();
  await promptBinding.getByLabel('输入方式', { exact: true }).selectOption('constant');
  await promptBinding.locator('textarea').fill(currentPrompt);
  await imageSettings.getByRole('button', { name: '保存设置', exact: true }).click();
  await imageSettings.waitFor({ state: 'hidden' });
  await imageCard.getByRole('button', { name: '设置', exact: true }).click();
  await imageSettings.getByRole('button', { name: '展开完整提示词', exact: true }).click();
  assert.equal(await historicalPromptView.textContent(), historicalPrompt,
    'Editing the current prompt must not rewrite a failed run\'s resolved input');
  assert.equal(await imageSettings.locator('.bound-input').first().locator('textarea').inputValue(), currentPrompt);
  // Stub the clipboard boundary so the button is exercised without replacing
  // the user's clipboard contents with a browser test fixture.
  await page.evaluate(() => {
    window.__uxCopiedPrompt = null;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.__uxCopiedPrompt = text; }
    } });
  });
  await imageSettings.getByRole('button', { name: '复制提示词', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__uxCopiedPrompt), historicalPrompt,
    'Copy must use the complete historical prompt, including all lines');
  const savedModeration = (await app.inject({ method: 'GET', url: `/api/tasks/${moderationTask.id}` })).json();
  assert.equal(savedModeration.task.graph.nodes.find(item => item.id === imageNodeId).data.inputsValues.prompt.content, currentPrompt);
  assert.equal(savedModeration.nodeRuns.find(item => item.nodeId === imageNodeId).inputs.prompt, historicalPrompt);
  assert.equal(savedModeration.runs.length, 1, 'Reviewing and editing a historical prompt must not schedule another run');
  await page.screenshot({ path: join(artifacts, 'ux-prompt-history.png'), fullPage: true });

  // Exercise the current Skill editor through the real API resource proxy.
  // Only the upstream resource catalog is an in-memory fixture; no real catalog is changed.
  await imageSettings.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
  const agentSettings = page.getByRole('dialog', { name: 'Agent 设置', exact: true });
  await agentSettings.getByRole('button', { name: /旧版无附件技能/ }).click();
  assert.equal(await agentSettings.getByLabel('SKILL.md 正文', { exact: true }).inputValue(), '# 旧技能');
  assert.equal(await agentSettings.locator('.skill-attachment').count(), 0, 'Legacy missing files must not crash the editor');
  await agentSettings.getByRole('button', { name: '＋ 新增 Skill', exact: true }).click();
  await agentSettings.getByLabel('Skill ID', { exact: true }).fill('ui-skill-fixture');
  await agentSettings.getByLabel('名称', { exact: true }).fill('离线资料阅读');
  await agentSettings.getByLabel('适用说明', { exact: true }).fill('仅用于本地回归的合成资料');
  await agentSettings.getByLabel('SKILL.md 正文', { exact: true }).fill('# 阅读方法\n按来源核对资料。');
  await agentSettings.getByRole('button', { name: '＋ 添加附件', exact: true }).click();
  await agentSettings.getByLabel('附件路径 1', { exact: true }).fill('references/checks.md');
  await agentSettings.getByLabel('附件内容 1', { exact: true }).fill('核对图片来源');
  const saveSkill = async (name, status = 200, container = agentSettings) => {
    const response = page.waitForResponse(response => response.url().endsWith('/api/agent-resources') && response.request().method() === 'PUT');
    await container.getByRole('button', { name, exact: true }).click();
    assert.equal((await response).status(), status);
    await waitFor(async () => !await agentSettings.getByRole('button', { name: '刷新资源', exact: true }).isDisabled(), 'Skill request must leave the editor interactive');
  };
  await saveSkill('创建 Skill');
  assert.equal(resources.skills.find(skill => skill.id === 'ui-skill-fixture').files[0].path, 'references/checks.md');
  assert.equal(Object.hasOwn(resourceWrites[0].skills[0], 'version'), false, 'New Skills must not send a version');
  await agentSettings.getByLabel('启用 Skill', { exact: true }).uncheck();
  await agentSettings.getByLabel('附件内容 1', { exact: true }).fill('新版来源检查');
  await saveSkill('按版本保存');
  assert.equal(resources.skills.find(skill => skill.id === 'ui-skill-fixture').enabled, false);
  assert.equal(resources.skills.find(skill => skill.id === 'ui-skill-fixture').files[0].content, '新版来源检查');
  await agentSettings.getByRole('button', { name: '移除附件', exact: true }).click();
  await saveSkill('按版本保存');
  assert.deepEqual(resources.skills.find(skill => skill.id === 'ui-skill-fixture').files, []);
  resources.skills.find(skill => skill.id === 'ui-skill-fixture').version = 'external-update';
  await agentSettings.getByLabel('名称', { exact: true }).fill('版本冲突仍保留的草稿');
  await saveSkill('按版本保存', 409);
  await agentSettings.getByRole('alert').filter({ hasText: '草稿已保留' }).waitFor();
  assert.equal(await agentSettings.getByLabel('名称', { exact: true }).inputValue(), '版本冲突仍保留的草稿');
  const refreshResources = page.waitForResponse(response => response.url().endsWith('/api/agent-resources') && response.request().method() === 'GET');
  await agentSettings.getByRole('button', { name: '刷新资源', exact: true }).click();
  assert.equal((await refreshResources).status(), 200);
  await agentSettings.getByRole('status').filter({ hasText: '资源列表已刷新' }).waitFor();
  assert.equal(await agentSettings.getByLabel('名称', { exact: true }).inputValue(), '版本冲突仍保留的草稿');
  assert.equal(await agentSettings.getByRole('button', { name: '按版本保存', exact: true }).isDisabled(), true,
    'Refreshing must not silently bind an old draft to the externally changed version');
  await agentSettings.getByRole('button', { name: '载入当前版本', exact: true }).click();
  await agentSettings.getByLabel('名称', { exact: true }).fill('版本冲突仍保留的草稿');
  await saveSkill('按版本保存');
  assert.equal(resourceWrites.at(-1).skills[0].version, 'external-update');
  await page.screenshot({ path: join(artifacts, 'ux-skill-management.png'), fullPage: true });
  await agentSettings.getByRole('button', { name: '删除 Skill', exact: true }).click();
  await saveSkill('确认删除', 200, page.getByRole('alertdialog', { name: '确认删除 Skill', exact: true }));
  assert(!resources.skills.some(skill => skill.id === 'ui-skill-fixture'));
  assert.equal(resourceWrites.at(-1).deleteSkills[0].expectedVersion, `fixture-v${resourceVersion}`);
  await agentSettings.getByRole('button', { name: '关闭 Agent 设置', exact: true }).click();

  // Persisted Skill read receipts must remain visible after later status and final answer.
  const auditRunResponse = await app.inject({ method: 'POST', url: `/api/tasks/${moderationTask.id}/chat`, payload: { message: '离线读取记录展示验证' } });
  assert.equal(auditRunResponse.statusCode, 200);
  const auditRun = auditRunResponse.json().run;
  assert.equal(await app.store.claimRun(auditRun.id), true);
  const readText = '已读取 Skill：离线技能 · 版本fixture-v1\n文件：references/checks.md · 范围0–30\n这是读取记录，是否按要求执行仍需核对结果。';
  for (const payload of [{ id: 'fixture-skill-read', type: 'status', toolName: 'skill.read', text: readText },
    { id: 'fixture-after-read', type: 'status', text: '离线验证已结束' }]) {
    const result = await app.inject({ method: 'POST', url: `/internal/tasks/${moderationTask.id}/runs/${auditRun.id}/events`, headers: { 'x-internal-token': 'ux-test-only' }, payload });
    assert.equal(result.statusCode, 200, result.body);
  }
  const auditSnapshot = (await app.inject({ method: 'GET', url: `/api/tasks/${moderationTask.id}` })).json();
  assert.equal((await app.inject({ method: 'POST', url: `/internal/tasks/${moderationTask.id}/actions`, headers: { 'x-internal-token': 'ux-test-only' },
    payload: { expectedRevision: auditSnapshot.task.revision, message: { text: '合成读取记录测试完成', runId: auditRun.id } } })).statusCode, 200);
  await app.store.finishRun(auditRun.id, 'succeeded');
  await page.reload();
  await page.getByText('合成读取记录测试完成', { exact: true }).waitFor();
  await page.getByText('Skill 读取记录 · 1 次', { exact: true }).click();
  assert.equal(await page.getByLabel('Skill 读取记录', { exact: true }).textContent(), readText);
  await page.screenshot({ path: join(artifacts, 'ux-skill-read-receipt.png'), fullPage: true });

  const viewerTask = (await app.inject({method:'POST',url:'/api/tasks',
    payload:{title:'图片修改界面验证',requirement:'离线验证选择旧图片版本再修改'}})).json();
  const viewerNodeId = 'versioned-image';
  const createViewerGraph = await app.inject({method:'PATCH',url:`/api/tasks/${viewerTask.id}/graph`,
    payload:{expectedRevision:0,operations:[{type:'add_node',node:{
      id:viewerNodeId,type:'image.generate',definitionVersion:imageDefinition.version,
      position:{x:120,y:100},data:{label:'版本图片',config:{size:validSize,count:1,preserveReference:false},
        inputsValues:{prompt:{type:'constant',content:'离线图片示例'}}},
    }}]}});
  assert.equal(createViewerGraph.statusCode,200,createViewerGraph.body);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
  const imageVersions = [];
  for (const version of [1,2]) {
    const boundary = 'viewer-fixture';
    const metadata = {taskId:viewerTask.id,kind:'generated',nodeId:viewerNodeId,version,
      filename:`viewer-${version}.png`,mimeType:'image/png',metadata:{}};
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n`),
      png,Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const result = await app.inject({method:'POST',url:`/internal/tasks/${viewerTask.id}/assets`,
      headers:{'x-internal-token':'ux-test-only','content-type':`multipart/form-data; boundary=${boundary}`},payload});
    assert.equal(result.statusCode,200,result.body);
    imageVersions.push(result.json());
  }
  // Give V1 its own saved production record before V2; file metadata alone
  // does not establish which canvas image position produced an old image.
  const historicalRun=(await app.inject({method:'POST',url:`/api/tasks/${viewerTask.id}/runs`,
    payload:{operation:'execute',scope:'node',nodeId:viewerNodeId}})).json();
  assert(await app.store.claimRun(historicalRun.id));
  const historicalRecord=await app.inject({method:'POST',url:`/internal/tasks/${viewerTask.id}/runs/${historicalRun.id}/node-runs`,
    headers:{'x-internal-token':'ux-test-only'},payload:{
      id:'viewer-historical-output',taskId:viewerTask.id,runId:historicalRun.id,nodeId:viewerNodeId,
      nodeType:'image.generate',definitionVersion:imageDefinition.version,status:'succeeded',
      inputs:{prompt:'离线图片示例'},config:{size:validSize,count:1,preserveReference:false},
      outputs:{images:[{assetId:imageVersions[0].id,version:1,mimeType:'image/png'}]},
      startedAt:new Date().toISOString(),finishedAt:new Date().toISOString(),
    }});
  assert.equal(historicalRecord.statusCode,200,historicalRecord.body);
  await app.store.finishRun(historicalRun.id,'succeeded');
  const legacyChat = (await app.inject({method:'POST',url:`/api/tasks/${viewerTask.id}/chat`,
    payload:{message:'历史图片交付目标，没有结构化验收清单'}})).json().run;
  assert(await app.store.claimRun(legacyChat.id));
  const completedRun = (await app.inject({method:'POST',url:`/api/tasks/${viewerTask.id}/runs`,
    payload:{operation:'execute',scope:'node',nodeId:viewerNodeId}})).json();
  assert.equal(await app.store.claimRun(completedRun.id),true);
  const record = await app.inject({method:'POST',url:`/internal/tasks/${viewerTask.id}/runs/${completedRun.id}/node-runs`,
    headers:{'x-internal-token':'ux-test-only'},payload:{
      id:'viewer-output',taskId:viewerTask.id,runId:completedRun.id,nodeId:viewerNodeId,
      nodeType:'image.generate',definitionVersion:imageDefinition.version,status:'succeeded',
      inputs:{prompt:'离线图片示例'},config:{size:validSize,count:1,preserveReference:false},
      outputs:{images:[{assetId:imageVersions[1].id,version:2,mimeType:'image/png'}]},
      startedAt:new Date().toISOString(),finishedAt:new Date().toISOString(),
    }});
  assert.equal(record.statusCode,200,record.body);
  await app.store.finishRun(completedRun.id,'succeeded');
  await app.store.finishRun(legacyChat.id,'succeeded');
  const queuedResume = (await app.store.listRuns(viewerTask.id)).find(run=>run.operation==='resume');
  if (queuedResume) await app.store.requestCancel(queuedResume.id);
  const legacyWorkspace = await app.store.workspace(viewerTask.id);
  assert.equal(legacyWorkspace.goal.acceptance, undefined);
  assert(legacyWorkspace.events.every(event=>event.type!=='goal.image_work_declared'));
  await page.goto(`${vite.resolvedUrls.local[0]}?task=${viewerTask.id}`);
  await openCollaboration();
  const legacyDelivery = page.getByRole('region', {name:'目标与专家团队'}).getByText('待补充交付计划', {exact:true});
  await legacyDelivery.waitFor({timeout:5000});
  await legacyDelivery.click();
  await page.getByRole('list', {name:'待满足的交付要求'}).getByText('此目标包含图片制作，验收清单必须包含图片交付项').waitFor();
  assert.equal(await page.getByText('已生成 0 张', {exact:false}).count(), 0);
  await page.screenshot({path:join(artifacts,'ux-legacy-image-delivery.png'),fullPage:true});
  // The next scenario needs a new goal whose parent is its quoted chat.
  assert.equal((await app.inject({method:'POST',url:`/api/tasks/${viewerTask.id}/goal/stop`})).statusCode, 200);
  console.log('PASS: legacy image results show the missing acceptance plan without a fabricated image count');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目素材', exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get('view'), 'assets');
  await page.reload();
  await page.getByRole('heading', { name: '项目素材', exact: true }).waitFor();
  await page.getByLabel('搜索项目素材', { exact: true }).fill('viewer-2');
  assert.equal(await page.locator('.asset-row').count(), 1);
  await page.getByRole('button', { name: '定位来源节点', exact: true }).click();
  await page.locator(`.flow-node[data-node-id="${viewerNodeId}"].referenced`).waitFor();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目素材', exact: true }).click();
  await page.getByLabel('搜索项目素材', { exact: true }).fill('viewer-2');
  await page.getByRole('button', { name: '预览与修改', exact: true }).click();
  await page.getByRole('dialog',{name:'viewer-2.png · V2',exact:true}).waitFor();
  await page.getByRole('button',{name:'查看图片版本：V1',exact:true}).click();
  const viewer = page.getByRole('dialog',{name:'viewer-1.png · V1',exact:true});
  await viewer.waitFor();
  assert.match(await viewer.locator('.region-surface img').getAttribute('src'),new RegExp(imageVersions[0].id));
  await viewer.getByRole('button',{name:'引用到对话',exact:true}).click();
  await viewer.waitFor({state:'hidden'});
  assert.match(await page.locator('.context-chip').innerText(),/viewer-1.png.*V1/);
  const quotedChat=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith(`/api/tasks/${viewerTask.id}/chat`));
  await page.getByLabel('向助手描述要求',{exact:true}).fill('后续只修改引用的 V1，先讨论');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const quotedRun=(await (await quotedChat).json()).run;
  assert.equal(quotedRun.contextRefs[0].assetId,imageVersions[0].id);
  assert.equal(quotedRun.contextRefs[0].version,1);
  await page.screenshot({path:join(artifacts,'ux-conversation-reference.png'),fullPage:true});
  await page.getByRole('button',{name:'修改图片',exact:true}).click();
  await page.getByRole('button',{name:'查看图片版本：V1',exact:true}).click();
  await viewer.waitFor();
  await viewer.getByLabel('修改说明',{exact:true}).fill('只将标题改成深绿色，保留构图');
  const editSubmitted = page.waitForResponse(response => response.request().method()==='POST'
    && new URL(response.url()).pathname.startsWith(`/api/tasks/${viewerTask.id}/canvas-images/`)
    && new URL(response.url()).pathname.endsWith('/edit'));
  await viewer.getByRole('button',{name:'生成修改版',exact:true}).click();
  const editResponse=await editSubmitted;
  assert.equal(editResponse.status(),200);
  const editReceipt=await editResponse.json();
  await viewer.waitFor({state:'hidden'});
  const editedSnapshot = (await app.inject({method:'GET',url:`/api/tasks/${viewerTask.id}`})).json();
  const editNode = editedSnapshot.task.graph.nodes.find(node => node.type==='image.edit');
  assert.equal(editNode.data.inputsValues.image.content.assetId,imageVersions[0].id,
    'Editing V1 must bind the exact selected historical asset');
  assert.equal(editNode.data.inputsValues.image.content.version,1);
  assert.equal(editNode.data.canvasRole,'candidate');
  assert.equal(editReceipt.run.canvasAction.kind,'edit');
  assert.equal(editReceipt.run.canvasAction.baseAssetId,imageVersions[0].id);
  assert.equal(editReceipt.run.goalId,undefined,'A manual canvas edit must not resume the discussion goal');
  assert.equal(editedSnapshot.canvasImages.find(image=>image.nodeId===viewerNodeId).current.assetId,imageVersions[1].id,
    'Submitting a candidate must leave the current image unchanged');
  assert.equal(editedSnapshot.runs.at(-1).nodeId,editNode.id);
  assert.equal(editedSnapshot.assets.length,2,'Submitting an edit must preserve existing image versions');
  assert.deepEqual((await app.inject({method:'GET',url:imageVersions[0].url})).rawPayload,png);
  await page.getByRole('dialog',{name:'处理结果',exact:true}).getByRole('button',{name:'查看运行记录',exact:true}).click();
  await page.getByRole('heading',{name:'运行记录',exact:true}).waitFor();
  assert.match(await page.locator('.run-list-item[aria-pressed="true"]').innerText(),new RegExp(editNode.data.label));
  await page.getByRole('button',{name:'画布工作台',exact:true}).click();

  await page.setViewportSize({width:390,height:844});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),
    'Mobile workspace must fit the viewport');
  await page.getByRole('button',{name:'画布',exact:true}).click();
  await page.getByTestId('flowgram-canvas').waitFor();
  await page.screenshot({path:join(artifacts,'ux-workbench-mobile-canvas.png'),fullPage:true});
  await page.getByRole('button',{name:'对话',exact:true}).click();
  const chatInput = page.getByLabel('向助手描述要求',{exact:true});
  await chatInput.fill('继续修改图片');
  const runsBeforeTyping = (await app.store.listRuns(viewerTask.id)).length;
  await chatInput.press('Shift+Enter');
  assert.equal(await chatInput.inputValue(),'继续修改图片\n');
  assert.equal((await app.store.listRuns(viewerTask.id)).length,runsBeforeTyping);
  let dropped=false;
  const attempts=[];
  const chatUrl=`**/api/tasks/${viewerTask.id}/chat`;
  await page.route(chatUrl,async route=>{
    attempts.push(route.request().postDataJSON());
    const accepted=await route.fetch();
    if(!dropped) {dropped=true;await route.abort('failed');}
    else await route.fulfill({response:accepted});
  });
  await chatInput.press('Enter');
  await waitFor(async()=>!await page.getByRole('button',{name:'发送',exact:true}).isDisabled(),'Failed response must leave the draft retryable');
  assert.equal(await chatInput.inputValue(),'继续修改图片\n');
  const sent = page.waitForResponse(response => response.request().method()==='POST'
    && response.url().endsWith(`/api/tasks/${viewerTask.id}/chat`));
  await chatInput.press('Enter');
  assert.equal((await sent).status(),200);
  assert.equal(attempts.length,2);
  assert.equal(attempts[0].requestId,attempts[1].requestId,'A lost response must not create another admission identity');
  assert.equal((await app.store.listRuns(viewerTask.id)).length,runsBeforeTyping+1);
  await page.unroute(chatUrl);
  const currentChats=(await app.store.listRuns(viewerTask.id)).filter(run=>run.operation==='chat');
  const questionParent=currentChats.at(-1);
  const questionResult=await app.inject({method:'POST',url:`/internal/tasks/${viewerTask.id}/questions`,headers:{'x-internal-token':'ux-test-only'},
    payload:{id:'ui-question',parentRunId:questionParent.id,text:'请选择图片比例',options:['横版','方形'],nodeIds:[viewerNodeId]}});
  assert.equal(questionResult.statusCode,200,questionResult.body);
  await openCollaboration();
  const questionCard=page.getByRole('region',{name:'待回答的问题',exact:true});
  await questionCard.waitFor();
  await page.screenshot({path:join(artifacts,'ux-conversation-question.png'),fullPage:true});
  await questionCard.getByRole('button',{name:'横版',exact:true}).click();
  assert.equal(await chatInput.inputValue(),'横版');
  const answered=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith(`/api/tasks/${viewerTask.id}/chat`));
  await chatInput.press('Enter');
  assert.equal((await answered).status(),200);
  await questionCard.waitFor({state:'hidden'});
  assert.equal((await app.store.workspace(viewerTask.id)).goal.questions[0].answer,'横版');
  await page.locator('.project-menu > summary').click();
  assert.equal(await page.getByRole('button',{name:'Agent 设置',exact:true}).isVisible(),true);
  await page.locator('.project-menu > summary').click();
  await page.screenshot({path:join(artifacts,'ux-workbench-mobile-chat.png'),fullPage:true});
  const mobileNav = page.getByRole('navigation', { name: '项目页面' });
  await mobileNav.getByRole('button', { name: '项目素材', exact: true }).click();
  await page.getByRole('heading', { name: '项目素材', exact: true }).waitFor();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), 'Mobile assets must fit the viewport');
  await openLegacyRuns(mobileNav);
  await page.getByRole('heading', { name: '运行记录', exact: true }).waitFor();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), 'Mobile runs must fit the viewport');
  await page.setViewportSize({width:1440,height:1000});
  await page.getByRole('button', { name: '返回项目列表', exact: true }).click();
  const search = page.getByRole('searchbox', { name: '搜索项目', exact: true });
  await search.fill('没有这样的项目');
  await page.getByRole('heading', { name: '没有匹配的项目', exact: true }).waitFor();
  await search.fill(viewerTask.title);
  assert.equal(await page.locator('.project-row-open').count(), 1, 'Project search must select the matching project');
  await page.getByRole('button', { name: '网格视图', exact: true }).click();
  assert.equal(await page.locator('.task-card').count(), 1);
  await page.getByRole('button', { name: '列表视图', exact: true }).click();
  await search.fill('');
  await page.getByLabel('项目排序', { exact: true }).selectOption('name');
  const sortedNames = await page.locator('.project-row-open strong').allTextContents();
  assert.deepEqual(sortedNames, [...sortedNames].sort((a,b)=>a.localeCompare(b, 'zh-CN')));
  assert.equal(unexpectedCalls, 0, 'No Agent execution request is allowed');
  assert.deepEqual(pageErrors, [], 'Browser must not have uncaught JavaScript errors');
  assert.deepEqual(syncErrors, [], 'FlowGram must not swallow graph synchronization errors');
  assert.deepEqual(renderWarnings, [], 'Cleared node inputs must remain valid controlled form values');
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, 'ux-regression.png'), fullPage: true });
  console.log('PASS: project navigation, asset provenance and exact-version chat/editing, linked run details, lost-response idempotence, persistent questions and answers, mobile pages, upload waits, safe deletion, failure recovery, unknown retry guard, immutable prompt history and Skill lifecycle');

  const acceptanceTask = (await app.inject({method:'POST',url:'/api/tasks',
    payload:{title:'验收要求调整',requirement:'独立鲜花图'}})).json();
  const chatForAcceptance = async message => {
    const {run} = (await app.inject({method:'POST',url:`/api/tasks/${acceptanceTask.id}/chat`,payload:{message}})).json();
    assert(await app.store.claimRun(run.id));
    const source = (await app.store.getTask(acceptanceTask.id)).messages.find(row=>row.role==='user'&&row.runId===run.id);
    return {run,source};
  };
  const saveAcceptance = async (run, acceptance) => {
    const saved = await app.inject({method:'POST',url:`/internal/tasks/${acceptanceTask.id}/goal`,
      headers:{'x-internal-token':'ux-test-only'},payload:{parentRunId:run.id,acceptance}});
    assert.equal(saved.statusCode,200,saved.body);
  };
  const original = '提供 5 张独立鲜花图，每张图不得出现文字';
  const initial = await chatForAcceptance(original);
  const firstContract = {schemaVersion:1,revision:1,sourceMessageIds:[initial.source.id],bindings:[],
    items:[{id:'internal-item',description:'独立鲜花图',role:'final',mediaType:'image',expectedCount:5,
      production:'independent',checks:[{id:'internal-no-text',description:'每张图不得出现文字',kind:'visual'}]}]};
  await saveAcceptance(initial.run,firstContract);
  await app.store.finishRun(initial.run.id,'succeeded');
  await page.goto(`${vite.resolvedUrls.local[0]}?task=${acceptanceTask.id}`);
  await openCollaboration();
  const acceptanceCard = page.getByRole('region',{name:'目标与专家团队'});
  await acceptanceCard.getByText(original,{exact:true}).waitFor();
  const update = acceptanceCard.getByText('最近的验收要求变更',{exact:true});
  assert.equal(await update.count(),0);
  const second = await chatForAcceptance('数量改成 3 张，撤掉不得出现文字的条件');
  const revised = {...firstContract,revision:2,sourceMessageIds:[initial.source.id,second.source.id],
    items:[{...firstContract.items[0],expectedCount:3,checks:[]}]};
  await saveAcceptance(second.run,revised);
  await update.waitFor({timeout:5000});
  const summary = acceptanceCard.getByText('独立鲜花图的预期数量由 5 改为 3',{exact:false});
  await summary.waitFor();
  assert.match(await summary.innerText(),/移除条件「每张图不得出现文字」/);
  await acceptanceCard.getByText(original,{exact:true}).waitFor();
  const before = await app.store.getTask(acceptanceTask.id);
  const addNode = await app.inject({method:'PATCH',url:`/api/tasks/${acceptanceTask.id}/graph`,
    payload:{expectedRevision:before.revision,operations:[{type:'add_node',node:{id:'internal-image-node',
      type:'image.generate',definitionVersion:imageDefinition.version,position:{x:100,y:120},
      data:{label:'花图',config:{size:validSize,count:1},inputsValues:{prompt:{type:'constant',content:'鲜花'}}}}}]}});
  assert.equal(addNode.statusCode,200,addNode.body);
  await saveAcceptance(second.run,{...revised,revision:3,bindings:[{itemId:'internal-item',nodeId:'internal-image-node',output:'images'}]});
  await page.reload();
  await openCollaboration();
  await summary.waitFor();
  assert.equal(await update.count(),1);
  assert.doesNotMatch(await summary.innerText(),/internal-/);
  await page.screenshot({path:join(artifacts,'task-delivery-reliability','final-fix-acceptance-delta.png'),fullPage:true});
  console.log('PASS: the goal card preserves the original requirement and shows count and removed-condition changes after a binding-only update');
} catch (error) {
  if (page && !page.isClosed()) {
    await mkdir(artifacts, { recursive: true });
    await page.screenshot({ path: join(artifacts, 'ux-failure.png'), fullPage: true });
    console.error('UX failure location:', page.url());
    console.error('Browser errors:', pageErrors);
    console.error('Browser console errors:', consoleErrors);
    console.error('Visible canvas records:', await page.locator('.gedit-flow-activity-node').evaluateAll(nodes => nodes.map(node => ({id: node.getAttribute('data-node-id'), text: node.textContent?.slice(0,200)}))));
  }
  throw error;
} finally {
  await browser?.close();
  await vite?.close();
  await app?.close();
  await new Promise(resolve => catalog.close(resolve));
  assert(resolve(folder).startsWith(resolve(tmpdir()) + sep));
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
