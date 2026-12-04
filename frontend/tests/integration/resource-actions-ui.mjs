import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from '../../node_modules/vite/dist/node/index.js';
import { root, startCoreRuntime } from '../../../api/test/integration/core-test-runtime.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
const artifacts = join(root, 'api/artifacts/resource-actions-20261203');
const evidence = process.env.RESOURCE_ACTIONS_EVIDENCE ?? 'ui';
assert.match(evidence, /^[a-z0-9-]+$/);
await mkdir(artifacts, { recursive: true });

let modelCalls = 0;
const guard = createHttpServer((_request, response) => {
  modelCalls++;
  response.writeHead(500).end('Model execution is disabled in this test');
});
let runtime, vite, browser, task;
const results = [];
const pageErrors = [];
const executionRequests = [];
const settingsPath = '/api/agent-resources';
const settings = page => page.getByRole('dialog', { name: 'Agent 设置', exact: true });
const library = page => page.getByRole('dialog', { name: '资源库', exact: true });
const confirmation = page => page.locator('.skill-delete-confirm');
const deleteButton = page => settings(page).getByRole('button', { name: '删除 Skill', exact: true });
const confirmButton = page => confirmation(page).getByRole('button', { name: '确认删除', exact: true });
const citationButton = row => row.getByRole('button', { name: '引用到对话', exact: true });
const chat = page => page.getByLabel('向助手描述要求');
const expectedDraft = '  保留我的要求。\n第二行仍在编辑。  ';
const fixture = (id, name, update = {}) => ({
  id, name, description: '隔离测试技能', content: '# 测试内容\n', enabled: true, files: [], ...update,
});
const longSkill = fixture('ui-long', '长内容测试技能', {
  content: '# 长内容\n' + '正文保留。\n'.repeat(250),
  files: Array.from({ length: 3 }, (_, index) => ({
    path: `references/file-${index}.md`, content: '长附件。\n'.repeat(160),
  })),
});
const disabledSkill = fixture('ui-disabled', '停用测试技能', { enabled: false });
const enabledSkill = fixture('ui-enabled', '启用测试技能');
const dependencyTarget = fixture('ui-dependent-target', '被依赖测试技能');
const conflictTarget = fixture('ui-conflict-target', '版本冲突测试技能');
const detailSkill = fixture('ui-detail-refresh', '说明刷新测试技能', { content: '# 旧版说明' });
const workflowName = '隔离测试工作流';

async function check(name, run, viewport = { width: 1440, height: 970 }) {
  const page = await browser.newPage({locale:'zh-CN', viewport });
  page.setDefaultTimeout(6500);
  page.on('pageerror', error => pageErrors.push(error.message));
  const writes = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === settingsPath) {
      writes.push(request.postDataJSON());
    }
  });
  await page.route(/\/api\/tasks\/[^/]+\/(chat|runs)(?:\?.*)?$/, route => {
    if (route.request().method() === 'POST') {
      executionRequests.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  try {
    const url = new URL(vite.resolvedUrls.local[0]);
    url.searchParams.set('task', task.id);
    await page.goto(url.href);
    await page.getByTestId('flowgram-canvas').waitFor({ state: 'attached' });
    const detail = await run(page, writes);
    results.push({ name, passed: true, ...(detail && { detail }) });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, passed: false, error: error.message });
    await screenshot(page, name + '-failure');
    console.error(`FAIL ${name}\n${error.stack}`);
  } finally {
    await page.close();
  }
}

const screenshot = (page, label) => page.screenshot({ path: join(artifacts, `${evidence}-${label}.png`) });
const responseTo = (page, path, method) => page.waitForResponse(response =>
  new URL(response.url()).pathname === path && response.request().method() === method);
const visibleBox = locator => locator.evaluate(element => new Promise(resolve => {
  const observer = new IntersectionObserver(([entry]) => {
    observer.disconnect();
    resolve({
      height: entry.boundingClientRect.height,
      visibleHeight: entry.intersectionRect.height,
      width: entry.boundingClientRect.width,
      visibleWidth: entry.intersectionRect.width,
      overflow: element.scrollWidth > element.clientWidth + 1,
    });
  });
  observer.observe(element);
}));
const readResources = () => runtime.request(settingsPath);
const writeResources = changes => runtime.request(settingsPath, 'PUT', changes);
const findSkill = async id => (await readResources()).skills.find(skill => skill.id === id);

async function holdFirstRequest(page, path, method, respond = route => route.continue()) {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let count = 0;
  await page.route(`**${path}`, async route => {
    if (route.request().method() !== method || ++count !== 1) return route.continue();
    await held;
    return respond(route);
  });
  return {
    request: page.waitForRequest(request => request.method() === method && new URL(request.url()).pathname === path),
    release,
    count: () => count,
  };
}

async function openLibrary(page) {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '资源库' }).click();
  return library(page);
}

async function openSettings(page, name) {
  const railButton = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 设置' });
  if (await railButton.isVisible()) await railButton.click();
  else {
    await page.getByLabel('更多项目操作').click();
    await page.getByRole('button', { name: 'Agent 设置', exact: true }).click();
  }
  if (name) await settings(page).getByRole('navigation', { name: 'Agent 资源' }).getByRole('button', { name }).click();
}

async function openSkills(page, skill) {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '资源库' }).click();
  await library(page).getByRole('tab', { name: 'Skill', exact: true }).click();
  const row = library(page).locator('article').filter({ has: page.getByText(skill.name, { exact: true }) });
  await row.waitFor();
  return row;
}

async function assertVisibleAtBottom(page, writes, label) {
  await openSettings(page, longSkill.name);
  await settings(page).getByLabel('SKILL.md 正文').fill('# 保留未保存的正文');
  await deleteButton(page).click();
  await confirmation(page).waitFor();
  await screenshot(page, label);
  const placement = await visibleBox(confirmation(page));
  assert.deepEqual(writes, [], 'The first click must only open a confirmation');
  assert(placement.visibleHeight >= placement.height - 1, `Confirmation clipped on first click: ${JSON.stringify(placement)}`);
  assert(placement.visibleWidth >= placement.width - 1 && !placement.overflow, 'Confirmation overflows horizontally');
  assert.equal(await page.locator('.agent-settings').evaluate(element => element.scrollWidth > element.clientWidth + 1), false);
  const modal = page.getByRole('alertdialog', { name: '确认删除 Skill' });
  const cancel = modal.getByRole('button', { name: '取消', exact: true });
  await cancel.waitFor();
  assert(await cancel.evaluate(button => document.activeElement === button), 'Initial focus must land on Cancel');
  assert((await modal.innerText()).includes(longSkill.name), 'Confirmation must name the captured Skill');
  assert((await modal.innerText()).includes(longSkill.id), 'Confirmation must identify the captured Skill');
  const current = await findSkill(longSkill.id);
  assert((await modal.innerText()).includes(current.version.slice(0, 8)), 'Confirmation must identify the captured version');
  await page.keyboard.press('Tab');
  assert(await modal.evaluate(element => element.contains(document.activeElement) || document.activeElement === document.body), 'Tab must never enter the editor');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert(await deleteButton(page).evaluate(button => document.activeElement === button), 'Escape must restore focus to the delete trigger');
  await page.keyboard.press('Enter');
  await cancel.waitFor();
  await page.keyboard.press('Enter');
  await modal.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, []);
  assert.equal(await settings(page).getByLabel('SKILL.md 正文').inputValue(), '# 保留未保存的正文');
  assert.equal((await findSkill(longSkill.id)).version, current.version);
  return placement;
}

try {
  await new Promise((resolve, reject) => {
    guard.once('error', reject);
    guard.listen(0, '127.0.0.1', resolve);
  });
  runtime = await startCoreRuntime({
    name: 'resource-actions-ui', modelUrl: `http://127.0.0.1:${guard.address().port}`, workerEnabled: false,
  });
  const dependency = fixture('ui-dependency', '依赖来源测试技能', {
    content: '# 读取\n/skills/ui-dependent-target/SKILL.md\n',
  });
  await writeResources({ skills: [longSkill, disabledSkill, enabledSkill, dependencyTarget, dependency, conflictTarget, detailSkill,
    fixture('ui-stale-disabled', '并发停用测试技能'), fixture('ui-stale-deleted', '并发删除测试技能'),
    fixture('ui-stale-changed', '并发更新测试技能')] });
  task = await runtime.request('/api/tasks', 'POST', { title: '隔离测试项目', requirement: '验证资源操作，不运行模型' });
  const frontend = join(root, 'frontend');
  vite = await createServer({
    configFile: join(frontend, 'vite.config.ts'), root: frontend, cacheDir: join(runtime.out, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': runtime.apiUrl } },
  });
  await vite.listen();
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });

  await check('confirmation-desktop', (page, writes) => assertVisibleAtBottom(page, writes, 'confirmation-desktop'));
  await check('confirmation-narrow', (page, writes) => assertVisibleAtBottom(page, writes, 'confirmation-narrow'), { width: 390, height: 500 });

  await check('dependency-visible', async (page, writes) => {
    await openSettings(page, dependencyTarget.name);
    await settings(page).getByLabel('SKILL.md 正文').fill('# 保留依赖目标草稿');
    const original = await findSkill(dependencyTarget.id);
    await deleteButton(page).click();
    const response = responseTo(page, settingsPath, 'PUT');
    await confirmButton(page).click();
    assert.equal((await response).status(), 400);
    assert.deepEqual(writes, [{ deleteSkills: [{ id: original.id, expectedVersion: original.version }] }]);
    assert.equal((await findSkill(original.id)).version, original.version);
    const alert = confirmation(page).getByRole('alert').filter({ hasText: 'ui-dependency' });
    await alert.waitFor();
    const placement = await visibleBox(alert);
    assert(placement.visibleHeight >= placement.height - 1, `Dependency feedback clipped: ${JSON.stringify(placement)}`);
    await screenshot(page, 'dependency-visible');
    await confirmation(page).getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await settings(page).getByLabel('SKILL.md 正文').inputValue(), '# 保留依赖目标草稿');
  }, { width: 390, height: 500 });

  await check('captured-version', async (page, writes) => {
    const original = await findSkill(conflictTarget.id);
    await openSettings(page, conflictTarget.name);
    await settings(page).getByLabel('SKILL.md 正文').fill('# 保留并发编辑草稿');
    await deleteButton(page).click();
    await writeResources({ skills: [{ ...original, name: '另一窗口更新后的名字' }] });
    const current = await findSkill(original.id);
    assert.notEqual(current.version, original.version);
    const response = responseTo(page, settingsPath, 'PUT');
    await confirmButton(page).click();
    assert.equal((await response).status(), 409);
    assert.deepEqual(writes, [{ deleteSkills: [{ id: original.id, expectedVersion: original.version }] }]);
    assert.equal((await findSkill(original.id)).version, current.version);
    const alert = confirmation(page).getByRole('alert').filter({ hasText: '版本已变化' });
    await alert.waitFor();
    const placement = await visibleBox(alert);
    assert(placement.visibleHeight >= placement.height - 1, `Version feedback clipped: ${JSON.stringify(placement)}`);
    await screenshot(page, 'captured-version');
    await confirmation(page).getByRole('button', { name: '取消', exact: true }).click();
    await settings(page).getByRole('button', { name: '刷新资源' }).click();
    await settings(page).getByRole('status').filter({ hasText: '资源列表已刷新' }).waitFor();
    assert.equal(await settings(page).getByLabel('SKILL.md 正文').inputValue(), '# 保留并发编辑草稿');
    await deleteButton(page).click();
    const text = await confirmation(page).innerText();
    assert(text.includes(current.name) && text.includes(current.version.slice(0, 8)));
    await page.keyboard.press('Escape');
    assert.equal(writes.length, 1);
  });

  await check('disabled-citation', async page => {
    const row = await openSkills(page, disabledSkill);
    assert(!(await citationButton(row).count()) || await citationButton(row).isDisabled(),
      'A Skill already disabled in the catalog can still be cited');
    await row.getByText('已停用', { exact: true }).waitFor();
  });

  await check('skill-detail-refresh', async page => {
    const row = await openSkills(page, detailSkill);
    const dialog = library(page);
    const detail = dialog.locator('.skill-content');
    await row.getByRole('button', { name: '查看说明' }).click();
    assert.match(await detail.textContent(), /旧版说明/);
    async function refreshSkills() {
      await dialog.getByRole('tab', { name: '工作流' }).click();
      const response = responseTo(page, '/api/resources/skills', 'GET');
      await dialog.getByRole('tab', { name: 'Skill', exact: true }).click();
      assert.equal((await response).status(), 200);
      await dialog.getByText('正在加载 Skill…', { exact: true }).waitFor({ state: 'hidden' });
    }
    const original = await findSkill(detailSkill.id);
    await writeResources({ skills: [{ ...original, content: '# 新版说明' }] });
    await refreshSkills();
    assert.match(await detail.textContent(), /新版说明/, 'An open Skill detail retained the old instructions after refetch');
    const updated = await findSkill(detailSkill.id);
    await writeResources({ deleteSkills: [{ id: updated.id, expectedVersion: updated.version }] });
    await refreshSkills();
    await detail.waitFor({ state: 'hidden' });
    assert.equal(await row.count(), 0);
  });

  for (const [change, id, name, expectedFeedback] of [
    ['disable', 'ui-stale-disabled', '并发停用测试技能', /停用/],
    ['delete', 'ui-stale-deleted', '并发删除测试技能', /删除|不存在/],
    ['update', 'ui-stale-changed', '并发更新测试技能', /更新|版本|变化/],
  ]) {
    await check('stale-citation-' + change, async page => {
      await chat(page).fill(expectedDraft);
      const row = await openSkills(page, { name });
      const original = await findSkill(id);
      if (change === 'delete') await writeResources({ deleteSkills: [{ id, expectedVersion: original.version }] });
      else await writeResources({ skills: [{ ...original, ...(change === 'disable' ? { enabled: false } : { name: name + '（新版本）' }) }] });
      await citationButton(row).click();
      const rejection = library(page).getByRole('alert').filter({ hasText: expectedFeedback });
      await Promise.race([rejection.waitFor(), library(page).waitFor({ state: 'hidden' })]);
      assert(await library(page).isVisible(), `A Skill caught by a concurrent ${change} was cited and the library closed`);
      await rejection.waitFor();
      await library(page).getByRole('button', { name: '关闭' }).click();
      assert.equal(await chat(page).inputValue(), expectedDraft);
    });
  }

  await check('citation-preserves-draft', async page => {
    await chat(page).fill(expectedDraft);
    const row = await openSkills(page, enabledSkill);
    await citationButton(row).click();
    await library(page).waitFor({ state: 'hidden' });
    const actual = await chat(page).inputValue();
    assert(actual.startsWith(expectedDraft + '\n\n'), `Skill citation replaced or trimmed the existing draft: ${JSON.stringify(actual)}`);
    assert(actual.includes(enabledSkill.name) && actual.includes(enabledSkill.id));
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '向助手描述要求');
  });

  await check('prompt-failure-visible', async page => {
    const graphPath = `/api/tasks/${task.id}/graph`;
    const before = (await runtime.snapshot(task.id)).task.graph;
    await page.route(`**${graphPath}`, route => route.request().method() === 'PATCH'
      ? route.fulfill({ status: 400, json: { error: { code: 'ISOLATED_REJECTION', message: '隔离测试：未写入画布，请重试' } } })
      : route.continue());
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '资源库' }).click();
    const dialog = library(page);
    await dialog.locator('.prompt-open').first().click();
    const editor = dialog.getByLabel('当前任务提示词正文');
    const draft = await editor.inputValue() + '\n隔离任务副本';
    await editor.fill(draft);
    const response = responseTo(page, graphPath, 'PATCH');
    await dialog.getByRole('button', { name: '加入画布', exact: true }).click();
    assert.equal((await response).status(), 400);
    const alert = dialog.getByRole('alert').filter({ hasText: '隔离测试：未写入画布，请重试' });
    await alert.waitFor();
    await screenshot(page, 'prompt-failure-visible');
    const placement = await visibleBox(alert);
    assert(placement.visibleHeight >= placement.height - 1, `Prompt failure clipped: ${JSON.stringify(placement)}`);
    assert(await alert.evaluate(element => document.activeElement === element), 'Prompt rejection feedback should receive focus');
    assert.equal(await editor.inputValue(), draft);
    assert.deepEqual((await runtime.snapshot(task.id)).task.graph, before);
    return placement;
  }, { width: 1440, height: 900 });

  for (const secondDetailLoading of [false, true]) {
    await check(secondDetailLoading ? 'delayed-prompt-failure-while-detail-loads' : 'delayed-prompt-failure-with-other-draft', async page => {
      const graphPath = `/api/tasks/${task.id}/graph`;
      const before = (await runtime.snapshot(task.id)).task.graph;
      const [first, second] = (await runtime.request('/api/resources/prompts')).items;
      const dialog = await openLibrary(page);
      const detail = dialog.locator('.prompt-detail');
      const editor = detail.getByLabel('当前任务提示词正文');
      const message = '隔离延迟拒绝：画布未写入';
      const patch = await holdFirstRequest(page, graphPath, 'PATCH', route => route.fulfill({
        status: 400, json: { error: { code: 'ISOLATED_REJECTION', message } },
      }));
      const laterDetail = secondDetailLoading
        ? await holdFirstRequest(page, `/api/resources/prompts/${encodeURIComponent(second.key)}`, 'GET')
        : undefined;
      const draftB = '正在编辑的第二条提示词副本';
      try {
        await dialog.locator('.prompt-open').first().click();
        await editor.waitFor();
        await dialog.getByRole('button', { name: '加入画布', exact: true }).click();
        const request = await patch.request;
        await dialog.locator('.prompt-open').nth(1).click();
        if (laterDetail) {
          await laterDetail.request;
          await detail.getByRole('status').filter({ hasText: '正在读取' }).waitFor();
        } else await editor.fill(draftB);
        patch.release();
        assert.equal((await request.response()).status(), 400);
        const alert = dialog.getByRole('alert').filter({ hasText: message });
        await alert.waitFor({ timeout: 2500 });
        assert((await alert.innerText()).includes(first.name), 'The alert must identify the prompt that was rejected');
        assert.equal(await detail.getByRole('alert').count(), 0, 'Rejection feedback appeared inside the other prompt detail');
        if (laterDetail) {
          laterDetail.release();
          await editor.fill(draftB);
        }
        assert(await editor.evaluate(element => document.activeElement === element), 'The other prompt must keep editor focus');
        assert.equal(await editor.inputValue(), draftB);
        assert.deepEqual((await runtime.snapshot(task.id)).task.graph, before);
        await screenshot(page, secondDetailLoading ? 'delayed-prompt-failure-detail-loads' : 'delayed-prompt-failure-other-draft');
      } finally {
        patch.release();
        laterDetail?.release();
      }
    });
  }

  for (const action of ['prompt', 'workflow']) {
    await check(`delayed-${action}-completion-after-reopen`, async page => {
      const graphPath = `/api/tasks/${task.id}/graph`;
      const before = (await runtime.snapshot(task.id)).task.graph;
      const oldBody = '提交前保存的第一条提示词';
      const newBody = '重新打开后编辑的新副本';
      const savedWorkflow = '延迟加载的隔离工作流';
      const savedNode = {
        id: 'held-load-template', type: 'text.template', definitionVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: '延迟加载文本', inputsValues: {}, config: { template: '已有工作流正文', variables: {} } },
      };
      if (action === 'workflow') await runtime.request('/api/resources/workflows', 'POST', {
        name: savedWorkflow, graph: { schemaVersion: 2, nodes: [savedNode], edges: [] },
      });
      const dialog = await openLibrary(page);
      const editor = dialog.getByLabel('当前任务提示词正文');
      const patch = await holdFirstRequest(page, graphPath, 'PATCH');
      try {
        if (action === 'prompt') {
          await dialog.locator('.prompt-open').first().click();
          await editor.fill(oldBody);
          await dialog.getByRole('button', { name: '加入画布', exact: true }).click();
        } else {
          await dialog.getByRole('tab', { name: '工作流', exact: true }).click();
          await dialog.locator('article').filter({ hasText: savedWorkflow })
            .getByRole('button', { name: '加载到当前任务', exact: true }).click();
        }
        const request = await patch.request;
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await openLibrary(page);
        await dialog.locator('.prompt-open').nth(1).click();
        await editor.fill(newBody);
        patch.release();
        assert.equal((await request.response()).status(), 200);
        await page.locator('.notice').filter({
          hasText: action === 'prompt' ? '提示词节点已加入画布' : '工作流已加入画布',
        }).waitFor();
        const after = (await runtime.snapshot(task.id)).task.graph;
        assert.equal(after.nodes.length, before.nodes.length + 1, 'The accepted write must complete in the original task');
        assert(after.nodes.some(node => node.data.config.template === (action === 'prompt' ? oldBody : savedNode.data.config.template)));
        assert(await dialog.isVisible(), `A dismissed ${action} operation closed the new library`);
        assert.equal(await editor.inputValue(), newBody);
        await screenshot(page, `delayed-${action}-completion-after-reopen`);
      } finally {
        patch.release();
      }
    });
  }

  await check('delayed-prompt-success-preserves-newer-copy', async page => {
    const graphPath = `/api/tasks/${task.id}/graph`;
    const before = (await runtime.snapshot(task.id)).task.graph;
    const submitted = '等待写入时已经提交的正文';
    const newer = submitted + '\n写入期间继续编辑的草稿';
    const dialog = await openLibrary(page);
    const editor = dialog.getByLabel('当前任务提示词正文');
    const add = dialog.getByRole('button', { name: '加入画布', exact: true });
    const patch = await holdFirstRequest(page, graphPath, 'PATCH');
    try {
      await dialog.locator('.prompt-open').first().click();
      await editor.fill(submitted);
      await add.click();
      const request = await patch.request;
      await editor.fill(newer);
      patch.release();
      assert.equal((await request.response()).status(), 200);
      await page.locator('.notice').filter({ hasText: '提示词节点已加入画布' }).waitFor();
      const saved = (await runtime.snapshot(task.id)).task.graph;
      const newNodes = saved.nodes.filter(node => !before.nodes.some(previous => previous.id === node.id));
      assert.deepEqual(newNodes.map(node => node.data.config.template), [submitted]);
      assert(await dialog.isVisible(), 'Success discarded later edits to the prompt that was submitted');
      assert.equal(await editor.inputValue(), newer);
      await dialog.getByRole('status').filter({ hasText: '提交时的正文已加入画布' }).waitFor();
      await screenshot(page, 'delayed-prompt-success-preserves-newer-copy');

      const subsequentResponse = responseTo(page, graphPath, 'PATCH');
      await add.click();
      assert.equal((await subsequentResponse).status(), 200);
      await dialog.waitFor({ state: 'hidden' });
      const after = (await runtime.snapshot(task.id)).task.graph;
      assert.equal(after.nodes.length, saved.nodes.length + 1);
      assert(after.nodes.some(node => node.data.config.template === newer));
      assert.equal(patch.count(), 2);
    } finally { patch.release(); }
  });

  await check('workflow-save-feedback', async page => {
    await page.getByLabel('更多项目操作').click();
    page.once('dialog', dialog => dialog.accept(workflowName));
    const response = responseTo(page, '/api/resources/workflows', 'POST');
    await page.getByRole('button', { name: '保存工作流', exact: true }).click();
    assert.equal((await response).status(), 200);
    assert((await runtime.request('/api/resources/workflows')).workflows.some(item => item.name === workflowName));
    const status = page.getByRole('status').filter({ hasText: workflowName });
    await status.waitFor({ timeout: 3000 });
    assert.match(await status.innerText(), /已保存/);
    await screenshot(page, 'workflow-save-feedback');
  });

  await check('workflow-save-single-flight', async page => {
    const path = '/api/resources/workflows';
    const name = '隔离检查工作流重复保存';
    const menu = page.getByLabel('更多项目操作');
    const button = page.getByRole('button', { name: '保存工作流', exact: true });
    page.on('dialog', dialog => dialog.accept(name));
    const held = await holdFirstRequest(page, path, 'POST');
    const savedRows = async () => (await runtime.request(path)).workflows.filter(item => item.name === name);
    try {
      await menu.click();
      await button.click();
      const request = await held.request;
      const pendingButton = page.getByRole('button', { name: /保存工作流/ });
      if (!(await menu.evaluate(summary => summary.parentElement.open))) await menu.click();
      if (await pendingButton.isEnabled()) {
        const overlapping = responseTo(page, path, 'POST');
        await pendingButton.click();
        assert.equal((await overlapping).status(), 200);
      }
      held.release();
      assert.equal((await request.response()).status(), 200);
      await page.getByRole('status').filter({ hasText: name }).waitFor();
      assert.equal(held.count(), 1, 'Two workflow POSTs were sent during a single save');
      assert.equal((await savedRows()).length, 1, 'An overlapping save created a duplicate resource');

      await page.waitForFunction(() => Array.from(document.querySelectorAll('button'))
        .some(element => element.textContent.trim() === '保存工作流' && !element.disabled));
      if (!(await menu.evaluate(summary => summary.parentElement.open))) await menu.click();
      const later = responseTo(page, path, 'POST');
      await button.click();
      assert.equal((await later).status(), 200);
      assert.equal(held.count(), 2);
      assert.equal((await savedRows()).length, 2, 'An intentional save after settlement must still work');
    } finally {
      held.release();
    }
  });

  await check('catalog-lifecycle', async (page, writes) => {
    const id = 'ui-created-skill';
    const name = '页面创建测试技能';
    const updatedName = '页面编辑测试技能';
    const dialog = settings(page);
    const status = dialog.getByRole('status');
    async function save(button = '按版本保存') {
      const response = responseTo(page, settingsPath, 'PUT');
      await dialog.getByRole('button', { name: button, exact: true }).click();
      assert.equal((await response).status(), 200);
      await status.filter({ hasText: /已保存/ }).waitFor();
    }
    await openSettings(page);
    await dialog.getByRole('button', { name: /新增 Skill/ }).click();
    await dialog.getByLabel('Skill ID').fill(id);
    await dialog.getByLabel('名称', { exact: true }).fill(name);
    await dialog.getByLabel('适用说明').fill('创建并编辑隔离测试技能');
    await dialog.getByLabel('SKILL.md 正文').fill('# 创建正文');
    await dialog.getByRole('button', { name: /添加附件/ }).click();
    await dialog.getByLabel('附件路径 1').fill('references/a.md');
    await dialog.getByLabel('附件内容 1').fill('附件文本');
    await save('创建 Skill');
    let skill = await findSkill(id);
    assert.equal(skill.name, name);
    assert.deepEqual(skill.files, [{ path: 'references/a.md', content: '附件文本' }]);

    await dialog.getByLabel('名称', { exact: true }).fill(updatedName);
    await dialog.getByLabel('SKILL.md 正文').fill('# 编辑正文');
    await dialog.getByRole('button', { name: '移除附件' }).click();
    await dialog.getByRole('checkbox', { name: '启用 Skill' }).uncheck();
    await save();
    const edited = await findSkill(id);
    assert.equal(edited.name, updatedName);
    assert(edited.content.endsWith('# 编辑正文'));
    assert.deepEqual(edited.files, []);
    assert.equal(edited.enabled, false);
    assert.notEqual(edited.version, skill.version);
    await dialog.getByRole('button', { name: '关闭 Agent 设置' }).click();
    await openSettings(page, updatedName);
    assert.equal(await dialog.getByRole('checkbox', { name: '启用 Skill' }).isChecked(), false);
    assert.equal(await dialog.getByRole('button', { name: '移除附件' }).count(), 0);
    assert.equal(await dialog.getByLabel('SKILL.md 正文').inputValue(), edited.content);
    await dialog.getByRole('checkbox', { name: '启用 Skill' }).check();
    await save();
    skill = await findSkill(id);
    assert.equal(skill.enabled, true);

    await dialog.getByRole('button', { name: /SOUL\.md/ }).click();
    const instruction = await dialog.getByLabel('完整说明').inputValue() + '\n\n隔离指令保存核验。';
    await dialog.getByLabel('完整说明').fill(instruction);
    await save();
    await dialog.getByRole('button', { name: /通用工作者/ }).click();
    const role = await dialog.getByLabel('角色指令').inputValue() + '\n隔离角色保存核验。';
    await dialog.getByLabel('角色指令').fill(role);
    await dialog.getByLabel('关联 Skill').fill(id);
    await save();
    let snapshot = await readResources();
    assert.equal(snapshot.instructions.find(item => item.name === 'SOUL.md').content, instruction);
    assert.equal(snapshot.roles.find(item => item.id === 'general').instructions, role);
    assert.deepEqual(snapshot.roles.find(item => item.id === 'general').skills, [id]);

    await dialog.getByRole('button', { name: updatedName }).click();
    await deleteButton(page).click();
    const before = writes.length;
    let release;
    const pause = new Promise(resolve => { release = resolve; });
    await page.route('**/api/agent-resources', async route => {
      if (route.request().method() === 'PUT') await pause;
      await route.continue();
    });
    const response = responseTo(page, settingsPath, 'PUT');
    try {
      const pending = page.waitForRequest(request => request.method() === 'PUT' && new URL(request.url()).pathname === settingsPath);
      await confirmButton(page).evaluate(button => { button.click(); button.click(); });
      await pending;
      await page.keyboard.press('Escape');
      assert(await confirmation(page).isVisible(), 'Escape dismissed a deletion while the write was pending');
      assert.equal(writes.length, before + 1, 'Two rapid confirmations sent multiple delete requests');
    } finally { release(); }
    assert.equal((await response).status(), 200);
    await status.filter({ hasText: /已删除/ }).waitFor();
    assert.deepEqual(writes.slice(before), [{ deleteSkills: [{ id, expectedVersion: skill.version }] }]);
    snapshot = await readResources();
    assert.equal(snapshot.skills.some(item => item.id === id), false);
    assert.deepEqual(snapshot.roles.find(item => item.id === 'general').skills, []);
    assert.equal(await dialog.getByRole('button', { name: updatedName }).count(), 0);
    await screenshot(page, 'catalog-lifecycle');
  });

  assert.deepEqual((await runtime.snapshot(task.id)).runs, [], 'Resource actions must never start a run');
  assert.deepEqual(executionRequests, [], 'No resource action may attempt execution');
  assert.equal(modelCalls, 0);
  assert.deepEqual(pageErrors, [], 'Resource actions must not cause page errors');
} finally {
  await browser?.close();
  await vite?.close();
  await runtime?.close();
  if (guard.listening) await new Promise(resolve => guard.close(resolve));
  await writeFile(join(artifacts, `${evidence}-results.json`), JSON.stringify({
    runtime: runtime?.out, results, modelCalls, executionRequests, pageErrors,
  }, null, 2));
}

assert(results.length && results.every(result => result.passed), `${results.filter(result => !result.passed).length} resource UI checks failed`);
