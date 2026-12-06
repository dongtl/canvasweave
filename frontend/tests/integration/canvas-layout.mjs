// Browser fixture. Each API request is intercepted; no live data or models.
import assert from "node:assert/strict";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {createServer} from "vite";
import react from "@vitejs/plugin-react";

const {chromium} = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const out = resolve("../api/artifacts/canvas-layout-implementation/frontend");
const reviewCase = process.env.LAYOUT_REVIEW_CASE;
await mkdir(out, {recursive: true});
const cacheDir = await mkdtemp(join(tmpdir(), "canvas-layout-vite-"));
const site = await createServer({cacheDir, plugins: [react()], server: {host: "127.0.0.1", port: 0, strictPort: true}, configFile: false});
await site.listen();
const checks = [];
const check = label => {checks.push(label); console.log("PASS " + label);};
const id = "fixture-layout";
const base = "/api/tasks/" + id;
const stamp = "2026-12-03T10:00:00.000Z";
const node = (id, type = "output", data = {}) => ({id, type, definitionVersion: 1, position: {x: 20, y: 20}, data: {label: id, ...data}});
const nodes = [
  node("source", "image.generate", {inputsValues: {prompt: {type: "constant", content: "TEST ONLY"}}, config: {count: 6}}),
  node("downstream", "output"),
  node("draft", "output"),
  node("hidden", "image.edit", {canvasRole: "candidate", canvasTarget: '["source","images",0]'}),
];
const graph = {schemaVersion: 2, nodes, edges: [{sourceNodeID: "source", targetNodeID: "downstream"}]};
const task = {id, title: "紧凑工作台测试", requirement: "测试任务要求", revision: 0, graph, messages: [], createdAt: stamp, updatedAt: stamp};
const otherTask = {...task, id: "fixture-other", title: "另一个测试项目", graph: structuredClone(graph)};
const activity = {
  id: "goal:record", goalId: "record", title: "检查测试项目里的结果", requirement: "逐项检查所有生成结果",
  status: "needs_verification", outputCount: 6, pendingIssueCount: 1, resolvedIssueCount: 0,
  canStop: true, unresolvedSubmission: true, openQuestions: [{id: "q", text: "需要保留哪张图？"}],
  outputs: [], sources: [], issues: [], runs: [], messages: [], stages: [], createdAt: stamp, updatedAt: stamp,
};
const assets = Array.from({length: 6}, (_, index) => ({
  id: "image-" + index, filename: "fixture-" + index + ".png", taskId: id, nodeId: "source", kind: "generated",
  mimeType: "image/png", version: index + 1, metadata: {}, createdAt: stamp,
}));
const canvasImages = assets.map((asset, index) => {
  const version = {id: asset.id, assetId: asset.id, assetVersion: asset.version, version: 1, origin: "generated", createdAt: stamp};
  return {id: JSON.stringify(["source", "images", index]), nodeId: "source", output: "images", index, label: "图片结果", current: version, versions: [version], candidateCount: 0, pendingNodeIds: []};
});
const definitions = [
  {type: "image.generate", label: "生成图片", inputSchema: {type: "object", properties: {prompt: {type: "string"}, references: {type: "array", items: {type: "object"}}}}, outputSchema: {images: {type: "array"}}, defaults: {config: {count: 1}}},
  {type: "output", label: "输出", inputSchema: {}, outputSchema: {}, defaults: {}},
  {type: "input", label: "输入", inputSchema: {}, outputSchema: {text: {type: "string"}}, defaults: {}},
  {type: "document.extract", label: "读取文档", inputSchema: {files: {type: "array", items: {type: "object"}}}, outputSchema: {}, defaults: {}},
].map(def => ({version: 1, description: def.label, category: "image", ...def}));
const original = structuredClone(graph);
const writes = [];
const runtimeErrors = [];
const mockRuns = [];
let afterLayoutWrite, snapshotUnavailable = false, latestSemanticEdit = 0;
let browser;
try {
  browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN});
  const page = await browser.newPage({locale:'zh-CN',viewport: {width: 1536, height: 1024}});
  page.setDefaultTimeout(7_000);
  await page.addInitScript(() => {
    if (localStorage.getItem('workbench:rail-collapsed') === null) localStorage.setItem('workbench:rail-collapsed', 'false');
  });
  page.on("pageerror", error => runtimeErrors.push(error.message));
  await page.route("**/api/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = decodeURIComponent(url.pathname);
    const reply = json => route.fulfill({json});
    if (path === "/api/diagnostics/frontend") return reply({accepted: true});
    if (path.endsWith("/events")) return route.fulfill({contentType: "text/event-stream", body: ": fixture\n\n"});
    if (path.startsWith("/api/assets/") && path.endsWith("/file"))
      return route.fulfill({contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="150" height="100"><rect width="150" height="100" fill="#8ca5c0"/></svg>'});
    if (request.method() === "GET") {
      if (path === "/api/tasks") return reply({tasks: [task, otherTask]});
      if (path === base) {
        if (snapshotUnavailable) return route.abort("failed");
        return reply({task, runs: mockRuns, nodeRuns: [], assets, canvasImages});
      }
      if (path === "/api/tasks/" + otherTask.id) return reply({task: otherTask, runs: [], nodeRuns: [], assets: [], canvasImages: []});
      if (path === "/api/tasks/" + otherTask.id + "/workspace") return reply({goal: null, agentTasks: [], entries: [], events: []});
      if (path === base + "/workspace") return reply({goal: {id: "record", taskId: id, status: "working", requirement: task.requirement, plan: []}, agentTasks: [], entries: [], events: [], semanticRevision: 0, layoutRevision: task.revision});
      if (path === base + "/activities/goal:record") return reply(activity);
      if (path === base + "/activities") return reply({activities: [activity]});
      if (path === "/api/node-definitions") return reply({definitions});
      if (path.endsWith("/conversation-events")) return reply({events: []});
      return route.fulfill({status: 404, json: {}});
    }
    const body = request.postDataJSON();
    writes.push({path, body});
    if (path === base + "/graph") {
      for (const op of body.operations) {
        if (op.type === "update_node") {
          const item = nodes.find(n => n.id === op.id);
          if (op.position) item.position = op.position;
          if (op.data) Object.assign(item.data, op.data);
          continue;
        }
        assert.equal(op.type, "set_positions");
        assert.equal(op.positions.length, graph.nodes.length);
        for (const item of op.positions) assert.deepEqual(nodes.find(n => n.id === item.id).position, item.expectedPosition);
        for (const item of op.positions) nodes.find(n => n.id === item.id).position = item.position;
      }
      task.revision++;
      if (afterLayoutWrite) {
        const interrupt = afterLayoutWrite;
        afterLayoutWrite = undefined;
        if (await interrupt() === "invalid") return reply({revision: task.revision});
        return route.abort("failed");
      }
      return reply(task);
    }
    if (path === base + "/canvas-operations") {
      if (body.run && body.expectedRevision < latestSemanticEdit)
        return route.fulfill({status: 409, json: {error: {code: "REVISION_CONFLICT", message: "工作流内容已变化，请读取最新状态"}}});
      if (!body.run) assert.equal(body.expectedRevision, task.revision);
      graph.nodes.push(body.node);
      graph.edges.push(...body.edges);
      task.revision++;
      const run = body.run ? {id: "simulated-" + mockRuns.length, taskId: id, operation: "execute", status: "succeeded", targetNodeIds: [body.node.id], createdAt: stamp, updatedAt: stamp} : undefined;
      if (run) mockRuns.push(run);
      return reply({task, run});
    }
    assert.fail("Unexpected mutating route " + path);
  });
  const button = name => page.getByRole("button", {name, exact: true});
  const dialog = page.getByRole("dialog");
  const shot = name => page.screenshot({path: join(out, name + ".png")});
  const card = id => page.locator('.flow-node[data-node-id="' + id + '"]');
  const saved = path => page.waitForResponse(response => response.url().endsWith(path) && response.request().method() !== "GET");
  const resetGraph = async () => {
    const seed = structuredClone(original);
    nodes.splice(0, nodes.length, ...seed.nodes);
    graph.edges.splice(0, graph.edges.length, ...seed.edges);
    task.revision++;
    await page.setViewportSize({width: 1536, height: 1024});
    await page.reload();
    await card("source").waitFor();
  };
  const failPatch = () => page.waitForEvent("requestfailed", {predicate: request => request.url().endsWith("/graph")});
  await page.goto("http://127.0.0.1:" + site.httpServer.address().port + "/?task=" + id);
  await card("source").waitFor();
  if (!reviewCase) {
  await page.getByRole("region", {name: "当前任务摘要"}).waitFor();
  const controls = ["一键整理", "收起导航", "展开任务摘要"];
  const missing = [];
  for (const name of controls) if (!(await button(name).count())) missing.push(name);
  assert.deepEqual(missing, [], "normal workbench must show organize, rail and activity controls");
  assert.equal(await card("hidden").count(), 1);
  const canvasBounds=await page.getByTestId("flowgram-canvas").boundingBox();
  assert.ok(canvasBounds.height>=650,JSON.stringify(canvasBounds));
  assert.equal(await page.getByText("需要保留哪张图？", {exact: true}).isVisible(), false);
  await button("展开任务摘要").click();
  await page.getByText("需要保留哪张图？", {exact: true}).waitFor();
  await button("查看任务详情").waitFor();
  await button("停止任务").waitFor();
  await shot("desktop-expanded-activity");
  await button("收起任务摘要").click();
  check("compact default with expandable task question, details and stop");

  const mutation = saved("/graph");
  await button("一键整理").click();
  await mutation;
  await button("撤销整理").waitFor();
  const bounds = await page.locator(".flow-node[data-node-id]").evaluateAll(items => items.map(el => {
    const {left, top, right, bottom} = el.getBoundingClientRect();
    return {left, top, right, bottom};
  }));
  for (const [index, a] of bounds.entries()) for (const b of bounds.slice(index + 1))
    assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, JSON.stringify(bounds));
  assert.deepEqual(graph.nodes.map(n => n.data), original.nodes.map(n => n.data));
  assert.deepEqual(graph.edges, original.edges);
  assert.ok(nodes[1].position.x > nodes[0].position.x + 316);
  await shot("desktop-arranged");
  const undo = saved("/graph");
  await button("撤销整理").click();
  await undo;
  await button("撤销整理").waitFor({state: "hidden"});
  assert.deepEqual(graph, original);
  const beforeDrag = saved("/graph");
  await button("一键整理").click();
  await beforeDrag;
  await button("撤销整理").waitFor();
  const downstreamHeader = card("downstream").locator("header");
  await downstreamHeader.click({trial: true, position: {x: 42, y: 12}});
  const downstream = await downstreamHeader.boundingBox();
  const downstreamPosition = structuredClone(nodes[1].position);
  const drag = saved("/graph");
  await page.mouse.move(downstream.x + 42, downstream.y + downstream.height / 2);
  await page.mouse.down();
  await page.mouse.move(downstream.x + 137, downstream.y + downstream.height / 2 + 73, {steps: 8});
  await page.mouse.up();
  await drag;
  await button("撤销整理").waitFor({state: "hidden"});
  assert.notDeepEqual(nodes[1].position, downstreamPosition);
  const again = saved("/graph");
  await button("一键整理").click();
  await again;
  await button("撤销整理").waitFor();
  check("measured multi-image cards arrange and undo; manual drag invalidates undo and hidden graph data is preserved");

  nodes[2].position = {x: 40, y: 2200};
  task.revision++;
  await button("刷新任务").click();
  await button("撤销整理").waitFor({state: "hidden"});
  const moved = structuredClone(nodes[2].position);
  for (let i = 0; i < 5; i++) {
    await button("添加操作").click();
    await dialog.getByRole("button", {name: "下一步：确认素材与要求"}).click();
    if (i === 0) {
      nodes.push(node("remote", "output"));
      nodes.at(-1).position = {x: 980, y: 80};
      task.revision++;
    }
    await dialog.getByRole("button", {name: "只添加操作", exact: true}).click();
    await dialog.waitFor({state: "hidden"});
    await card(nodes.at(-1).id).waitFor();
  }
  const added = nodes.slice(-5);
  for (const [index, a] of added.entries()) for (const b of added.slice(index + 1))
    assert.ok(Math.abs(a.position.x - b.position.x) >= 316 || Math.abs(a.position.y - b.position.y) >= 180);
  assert.deepEqual(nodes[2].position, moved);
  assert.equal(writes.filter(entry => entry.path.endsWith("/canvas-operations")).length, 5);
  check("five latest-graph save-only insertions retain the moved position and start no runs");

  const stored = structuredClone(graph);
  const expandedRail = (await page.getByRole("navigation", {name: "主导航"}).boundingBox()).width;
  await button("收起导航").click();
  const compactRail = (await page.getByRole("navigation", {name: "主导航"}).boundingBox()).width;
  assert.ok(expandedRail >= 150 && compactRail >= 48 && compactRail <= 72);
  await page.reload();
  await button("展开导航").waitFor();
  assert.deepEqual(graph, stored);
  await button("查看全图").click();
  await card("source").waitFor();
  await shot("desktop-collapsed-rail");
  await button("展开导航").click();
  await button("收起导航").waitFor();
  check("saved positions survive refresh and keyboard-accessible navigation can collapse and expand");

  await page.setViewportSize({width: 390, height: 844});
  await page.reload();
  await button("画布").click();
  await button("一键整理").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.getByRole("navigation", {name: "主导航"}).isVisible(), false);
  await page.getByRole("navigation", {name: "项目页面"}).waitFor();
  await shot("mobile-390");
  check("390-pixel project retains accessible canvas and navigation without horizontal overflow");
  }

  if (!reviewCase || reviewCase === "receipt") {
    await resetGraph();
    const expectedPositions = () => nodes.map(n => ({id: n.id, position: {...n.position}}));
    const before = expectedPositions();
    afterLayoutWrite = () => {snapshotUnavailable = true;};
    const unavailable = page.waitForEvent("requestfailed", {predicate: request => request.url().endsWith(base)});
    await button("一键整理").click();
    await unavailable;
    assert.notDeepEqual(expectedPositions(), before, "the intercepted PATCH must already have committed");
    assert.equal(await button("撤销整理").count(), 0);
    snapshotUnavailable = false;
    await button("刷新任务").click();
    await button("撤销整理").waitFor({timeout: 4000});
    const undo = saved("/graph");
    await button("撤销整理").click();
    await undo;
    assert.deepEqual(expectedPositions(), before);
    check("committed layout survives a dropped PATCH response and temporarily unavailable snapshot, then undoes exactly");

    afterLayoutWrite = () => "invalid";
    await button("一键整理").click();
    await button("撤销整理").waitFor();
    const malformedUndo = saved("/graph");
    await button("撤销整理").click();
    await malformedUndo;
    assert.deepEqual(expectedPositions(), before);
    check("an invalid successful response is reconciled against the persisted snapshot");

    afterLayoutWrite = () => {
      nodes[1].position = {x: 951, y: 812};
      task.revision++;
    };
    const remoteFailure = failPatch();
    await button("一键整理").click();
    await remoteFailure;
    await page.waitForFunction(() => document.querySelector('[data-arranging="false"]'));
    assert.equal(await button("撤销整理").count(), 0);
    assert.deepEqual(nodes[1].position, {x: 951, y: 812});
    check("remote movement before receipt reconciliation never offers a stale inverse");

    await resetGraph();
    let pendingRequest, finishRequest;
    const serverApplied = new Promise(resolve => {pendingRequest = resolve;});
    const holdResponse = new Promise(resolve => {finishRequest = resolve;});
    afterLayoutWrite = async () => {
      otherTask.graph = structuredClone(graph);
      pendingRequest();
      await holdResponse;
    };
    await button("一键整理").click();
    await serverApplied;
    const loadedOther = page.waitForResponse(r => r.url().endsWith("/api/tasks/" + otherTask.id));
    await page.getByLabel("当前项目", {exact: true}).selectOption(otherTask.id);
    await loadedOther;
    await button("一键整理").waitFor();
    try {
      assert.equal(await button("一键整理").isEnabled(), true, "old requests cannot lock layout controls for the next project");
    } catch (e) {
      finishRequest();
      throw e;
    }
    const switchedFailure = failPatch();
    finishRequest();
    await switchedFailure;
    await button("一键整理").waitFor();
    assert.equal(await button("撤销整理").count(), 0);
    await page.getByLabel("当前项目", {exact: true}).selectOption(id);
    await card("source").waitFor();
    assert.equal(await button("撤销整理").count(), 0);
    check("a late layout receipt cannot install undo after switching projects");
  }

  if (!reviewCase || reviewCase === "authority") {
    await resetGraph();
    const textNode = node("text-input", "input", {inputsValues: {text: {type: "constant", content: "点击时的文案"}}});
    textNode.position = {x: -450, y: 35};
    nodes.push(textNode);
    task.revision++;
    await page.reload();
    await card("text-input").waitFor();
    await button("添加操作").click();
    await dialog.getByRole("button", {name: "高级流程", exact: true}).click();
    await dialog.getByLabel("搜索操作").fill("image.generate");
    await dialog.getByRole("button", {name: "下一步：确认素材与要求"}).click();
    await dialog.getByLabel("输入方式", {exact: true}).first().selectOption("ref");
    await dialog.getByLabel("选择节点输出", {exact: true}).selectOption(JSON.stringify(["text-input", "text"]));
    const changed = structuredClone(graph);
    const count = mockRuns.length;
    const expectedForClick = task.revision;
    textNode.data.inputsValues.text.content = "其他客户端的新文案";
    changed.nodes.find(n => n.id === textNode.id).data.inputsValues.text.content = textNode.data.inputsValues.text.content;
    latestSemanticEdit = ++task.revision;
    const conflict = saved("/canvas-operations");
    await dialog.getByRole("button", {name: "添加并生成", exact: true}).click();
    assert.equal((await conflict).status(), 409, "execution must submit its click-time revision");
    await dialog.getByText("工作流内容已变化", {exact: false}).waitFor();
    assert.deepEqual(graph, changed);
    assert.equal(mockRuns.length, count);
    assert.equal(writes.at(-1).body.expectedRevision, expectedForClick);
    check("refreshing an execution request never adopts a concurrent change to upstream text");

    textNode.position = {x: -760, y: -20};
    task.revision++;
    const positionOnly = saved("/canvas-operations");
    await dialog.getByRole("button", {name: "添加并生成", exact: true}).click();
    assert.equal((await positionOnly).status(), 200);
    await dialog.waitFor({state: "hidden"});
    assert.equal(writes.at(-1).body.expectedRevision, latestSemanticEdit);
    assert.equal(mockRuns.length, count + 1);
    assert.ok(nodes.at(-1).position.x > textNode.position.x);
    check("a position-only revision still admits the configured run with fresh geometry");
  }

  if (!reviewCase || reviewCase === "document") {
    await resetGraph();
    const doc = node("document-source", "input");
    doc.position = {x: -470, y: 185};
    nodes.push(doc);
    assets.push({id: "fixture-pdf", filename: "fixture.pdf", taskId: id, nodeId: doc.id, kind: "source", mimeType: "application/pdf", metadata: {}, createdAt: stamp});
    task.revision++;
    await page.reload();
    const editor = page.getByTestId("flowgram-canvas");
    await editor.hover();
    await page.mouse.wheel(5000, 4000);
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-node-id="document-source"]').getBoundingClientRect();
      return card.right < -500 || card.bottom < -500;
    });
    await button("添加操作").click();
    await dialog.getByRole("button", {name: "素材准备", exact: true}).click();
    await dialog.getByRole("button", {name: "下一步：确认素材与要求"}).click();
    await dialog.getByLabel("选择项目文档").selectOption("fixture-pdf");
    const operation = saved("/canvas-operations");
    await dialog.getByRole("button", {name: "只添加操作", exact: true}).click();
    await operation;
    await dialog.waitFor({state: "hidden"});
    const {node: addedNode, edges} = writes.at(-1).body;
    assert.ok(addedNode.position.x >= doc.position.x + 320 && addedNode.position.x < doc.position.x + 1300 &&
      Math.abs(addedNode.position.y - doc.position.y) < 800, JSON.stringify(addedNode.position));
    assert.deepEqual(addedNode.data.inputsValues.files, {type: "constant", content: [{assetId: "fixture-pdf"}]});
    assert.deepEqual(edges, []);
    check("reading a selected PDF anchors near its uploading node and saves the original constant binding");
  }

  assert.deepEqual(runtimeErrors, []);
  await writeFile(join(out, reviewCase ? "browser-" + reviewCase + ".json" : "browser-report.json"), JSON.stringify({checks, writes, runtimeErrors}, null, 2));
} finally {
  await browser?.close();
  await site.close();
  await rm(cacheDir, {recursive: true, force: true, maxRetries: 5});
}
