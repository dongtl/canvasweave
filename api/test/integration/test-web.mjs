import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createServer } from "../../../frontend/node_modules/vite/dist/node/index.js";
import { createApp } from "../../dist/app.js";

const sourceRoot=fileURLToPath(new URL('../../../',import.meta.url));
const artifacts=join(sourceRoot,'api/artifacts');
await mkdir(artifacts,{recursive:true});

// A finite integration check: real API + real FlowGram, no external models.
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const folder = await mkdtemp(join(tmpdir(), "media-web-"));
const app = await createApp({
  databasePath: join(folder, "db.sqlite"),
  storagePath: join(folder, "files"),
  workerEnabled: false,
  internalToken: "integration-only",
});
let vite, browser;
try {
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  await app.startWorker();
  vite = await createServer({
    configFile: resolve(sourceRoot,"frontend/vite.config.ts"),
    root: resolve(sourceRoot,"frontend"),
    server: { host: "127.0.0.1", port: 0, proxy: { "/api": address } },
  });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_BIN
      ? { executablePath: process.env.CHROME_BIN }
      : {}),
  });
  const page = await browser.newPage({ locale:'zh-CN',
    viewport: { width: 1440, height: 1000 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin);
  await page.getByRole("button", { name: "创建第一个任务" }).click();
  await page
    .getByLabel("这次想制作什么？")
    .fill("保留产品颜色，根据材料制作三张产品宣传图和朋友圈文案。");
  await page.getByRole("button", { name: "开始任务", exact: true }).click();
  await page.getByTestId("flowgram-canvas").waitFor();
  const task = (await (await fetch(address + "/api/tasks")).json()).tasks[0];
  const snap = async () =>
    await (await fetch(address + `/api/tasks/${task.id}`)).json();
  await page.getByRole("button", { name: "添加节点" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "图片生成", exact: true })
    .click();
  await page.locator(".flow-node").waitFor();
  await page
    .locator(".flow-node")
    .getByRole("button", { name: "设置" })
    .click();
  await page.getByLabel("节点名称", { exact: true }).fill("主视觉产品图");
  await page
    .getByLabel("提示词", { exact: true })
    .fill("保留红色产品，不修改Logo。");
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await page
    .locator(".flow-node header strong")
    .filter({ hasText: "主视觉产品图" })
    .waitFor();
  const initial = (await snap()).task.graph.nodes[0];
  const box = await page.locator(".flow-node header").boundingBox();
  assert(box, "FlowGram node must be visible");
  await page.mouse.move(box.x + 90, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 190, box.y + 110, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction(() =>
    document
      .querySelector(".canvas-panel>header")
      ?.textContent?.includes("工作流版本"),
  );
  const deadline = Date.now() + 10000;
  let after;
  do {
    after = await snap();
    if (after.task.graph.nodes[0].position.x !== initial.position.x) break;
    await new Promise((r) => setTimeout(r, 100));
  } while (Date.now() < deadline);
  assert.notEqual(
    after.task.graph.nodes[0].position.x,
    initial.position.x,
    "drag must persist position",
  );
  assert.equal(
    after.task.graph.nodes[0].data.prompt,
    "保留红色产品，不修改Logo。",
  );
  // Keep a real graph response in flight while the operator sends a chat.
  let releaseSave,saveEntered,saveDelivered;
  const saveGate=new Promise(r=>{releaseSave=r;});
  const savingRequest=new Promise(r=>{saveEntered=r;});
  const deliveredRequest=new Promise(r=>{saveDelivered=r;});
  await page.route(`**/api/tasks/${task.id}/graph`,async route=>{
    const response=await route.fetch();saveEntered();await saveGate;await route.fulfill({response});saveDelivered();
  });
  const movedBox=await page.locator('.flow-node header').boundingBox();
  await page.mouse.move(movedBox.x+70,movedBox.y+20);await page.mouse.down();await page.mouse.move(movedBox.x+150,movedBox.y+40,{steps:10});await page.mouse.up();
  await savingRequest;
  await page.getByLabel('向助手描述要求').fill('请说明最新流程');
  const chatResponse=page.waitForResponse(r=>r.url().endsWith(`/api/tasks/${task.id}/chat`)&&r.request().method()==='POST');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const queuedWhileSaving=(await snap()).runs.filter(r=>r.operation==='chat').length;
  releaseSave();await deliveredRequest;await page.unroute(`**/api/tasks/${task.id}/graph`);
  assert.equal(queuedWhileSaving,0,'chat must wait until draft save resolves');
  assert.equal((await chatResponse).status(),200);
  await page.getByText('请说明最新流程',{exact:true}).waitFor();
  const chatRun=(await snap()).runs.find(r=>r.operation==='chat');
  const chatInput=await app.store.getSnapshot(chatRun.id);
  assert.deepEqual(chatInput.task.graph.nodes[0].position,(await snap()).task.graph.nodes[0].position);
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
    "base64",
  );
  const assets = [];
  for (const version of [1, 2]) {
    const form = new FormData();
    form.append(
      "metadata",
      JSON.stringify({
        taskId: task.id,
        kind: "layout",
        filename: `产品图-V${version}.png`,
        mimeType: "image/png",
        nodeId: initial.id,
        version,
        metadata: {},
      }),
    );
    form.append("file", new Blob([bytes], { type: "image/png" }), "image.png");
    const response = await fetch(
      address + `/internal/tasks/${task.id}/assets`,
      {
        method: "POST",
        headers: { "X-Internal-Token": "integration-only" },
        body: form,
      },
    );
    assert.equal(response.status, 200);
    assets.push(await response.json());
  }
  after = await snap();
  const result = await fetch(address + `/internal/tasks/${task.id}/actions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Internal-Token": "integration-only",
    },
    body: JSON.stringify({
      expectedRevision: after.task.revision,
      operations: [
        {
          type: "update_node",
          id: initial.id,
          data: { assetId: assets[1].id },
        },
      ],
      message: {
        text: "已保留两个版本，下面是第一版。",
        refs: [{ assetId: assets[0].id, nodeId: initial.id, version: 1 }],
      },
    }),
  });
  assert.equal(result.status, 200);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page.locator(".result-ref").click();
  assert.equal(
    await page.locator(".app-shell").getAttribute("data-layout"),
    "both",
  );
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(".node-image img")
        ?.getAttribute("src")
        ?.includes(id),
    assets[0].id,
  );
  await page.getByRole("button", { name: "放大查看主视觉产品图" }).click();
  await page.getByRole("dialog").waitFor();
  assert((await page.getByRole("dialog").innerText()).includes("V1"));
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.reload();
  await page.locator(".flow-node").waitFor();
  assert.equal(
    (await snap()).task.graph.nodes[0].data.assetId,
    assets[1].id,
    "viewing an old version must not change saved selection",
  );
  await page.getByRole('button',{name:'添加节点'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'检查与返修',exact:true}).click();
  await page.locator('.flow-node').nth(1).waitFor();
  await page.getByRole('button',{name:'查看全图',exact:true}).click();
  await page.locator('.canvas-editor').evaluate(el=>new Promise(resolve=>{
    let previous='',stable=0;
    const frame=()=>{const value=Array.from(el.querySelectorAll('[data-port-entity-type]')).map(n=>{const b=n.getBoundingClientRect();return [b.x.toFixed(1),b.y.toFixed(1)].join(',');}).join(';');stable=value===previous?stable+1:0;previous=value;if(stable>=8)resolve(true);else requestAnimationFrame(frame);};frame();
  }));
  const review=(await snap()).task.graph.nodes.find(n=>n.type==='review');
  assert.equal(review.data.approved,false,'manually added review must wait for operator approval');
  const imageNode=page.locator(`.gedit-flow-activity-node[data-node-id="${initial.id}"]`);
  const reviewNode=page.locator(`.gedit-flow-activity-node[data-node-id="${review.id}"]`);
  const from=await imageNode.locator('[data-port-entity-type="output"]').boundingBox();
  const to=await reviewNode.locator('[data-port-entity-type="input"]').boundingBox();
  assert(from&&to,'FlowGram connection ports must be visible');
  await page.mouse.move(from.x+from.width/2,from.y+from.height/2);await page.mouse.down();
  await page.mouse.move(to.x+to.width/2,to.y+to.height/2,{steps:15});await page.mouse.up();
  const edgeDeadline=Date.now()+10000;
  do{after=await snap();if(after.task.graph.edges.length)break;await new Promise(r=>setTimeout(r,100));}while(Date.now()<edgeDeadline);
  if(!after.task.graph.edges.length){await page.screenshot({path:join(artifacts,'connection-debug.png')});console.log('connection state',await page.locator('.notice').allTextContents(),errors);}
  assert.deepEqual(after.task.graph.edges,[{sourceNodeID:initial.id,targetNodeID:review.id}],'a drawn connection must be saved');
  await reviewNode.getByRole('button',{name:'设置'}).click();
  await page.getByLabel('人工检查状态').selectOption('approved');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  assert.equal((await snap()).task.graph.nodes.find(n=>n.id===review.id).data.approved,true);
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({
    path: join(artifacts,"workbench-integration.png"),
    fullPage: true,
  });
  let releaseOld,enteredOld,deliveredOld;
  const oldGate=new Promise(r=>{releaseOld=r;}),oldEntered=new Promise(r=>{enteredOld=r;}),oldDelivered=new Promise(r=>{deliveredOld=r;});
  await page.route(`**/api/tasks/${task.id}/graph`,async route=>{const response=await route.fetch();enteredOld();await oldGate;await route.fulfill({response});deliveredOld();});
  await page.getByLabel('向助手描述要求').fill('这句话只属于旧任务');
  await imageNode.getByRole('button',{name:'设置'}).click();
  await page.getByLabel('节点名称',{exact:true}).fill('旧任务的延迟修改');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await oldEntered;await page.getByRole('button',{name:'关闭',exact:true}).click();
  await page.getByRole('button',{name:'新建任务',exact:true}).click();
  await page.getByLabel('这次想制作什么？').fill('新任务独立保存');
  await page.getByRole('button',{name:'开始任务',exact:true}).click();
  await page.waitForFunction(oldId=>document.querySelector('select[aria-label="当前任务"]')?.value!==oldId,task.id);
  await page.getByTestId('flowgram-canvas').waitFor();
  const newTaskId=await page.getByLabel('当前任务').inputValue();
  releaseOld();await oldDelivered;await page.unroute(`**/api/tasks/${task.id}/graph`);
  await page.getByRole('button',{name:'刷新任务',exact:true}).click();
  assert.notEqual(newTaskId,task.id);
  assert.equal(await page.getByLabel('向助手描述要求').inputValue(),'','draft text must not cross tasks');
  assert.equal(await page.locator('.flow-node').count(),0,'an old response must not replace the new task canvas');
  assert((await page.locator('.canvas-panel>header').innerText()).includes('新任务独立保存'));
  // A conflict response arriving after a task switch must not retry the old draft.
  await page.getByLabel('当前任务').selectOption(task.id);
  await page.locator('.flow-node').first().waitFor();
  await page.getByRole('button',{name:'查看全图',exact:true}).click();
  let releaseConflict,enterConflict;
  const conflictGate=new Promise(r=>{releaseConflict=r;}),conflictEntered=new Promise(r=>{enterConflict=r;});
  let conflictPatches=0;
  await page.route(`**/api/tasks/${task.id}/graph`,async route=>{
    conflictPatches++;enterConflict();await conflictGate;
    await route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:{code:'REVISION_CONFLICT',message:'Old task conflict'}})});
  });
  await page.locator('.canvas-editor').evaluate(el=>new Promise(resolve=>{
    let old='',stable=0;const frame=()=>{const b=el.querySelector('.flow-node').getBoundingClientRect();const v=[b.x.toFixed(1),b.y.toFixed(1)].join(',');stable=v===old?stable+1:0;old=v;if(stable>=8)resolve(true);else requestAnimationFrame(frame);};frame();
  }));
  const retryBox=await page.locator('.flow-node header').first().boundingBox();
  await page.mouse.move(retryBox.x+90,retryBox.y+20);await page.mouse.down();
  await page.mouse.move(retryBox.x+170,retryBox.y+60,{steps:10});await page.mouse.up();
  await conflictEntered;
  await page.getByLabel('当前任务').selectOption(newTaskId);
  await page.waitForFunction(()=>document.querySelectorAll('.flow-node').length===0);
  releaseConflict();
  await page.getByRole('button',{name:'刷新任务',exact:true}).click();
  await new Promise(r=>setTimeout(r,600));
  assert.equal(conflictPatches,1,'a conflict on an inactive task must not retry its PATCH');
  assert(!(await page.locator('.notice').allTextContents()).some(t=>t.includes('Old task conflict')));
  await page.unroute(`**/api/tasks/${task.id}/graph`);
  assert.deepEqual(errors, [], "browser should not report uncaught errors");
  console.log(
    "PASS: task creation, real FlowGram rendering/drag/persistence, parameters, historical result location and canvas enlargement.",
  );
} finally {
  await browser?.close();
  await vite?.close();
  await app.close();
  await rm(folder, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}
