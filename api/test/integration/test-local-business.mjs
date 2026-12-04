// v2 API -> Agent execution contract, using only synthetic data and loopback models.
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer as createTcpServer} from 'node:net';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApp} from '../../dist/app.js';
import {deliveryReviewRequest, latestToolReceipt, startLocalModel, visualDecision} from './local-model.mjs';
import {fontEnvironment} from './font-config.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const out = join(root, 'api/artifacts', `business-v2-${Date.now()}`);
const python = join(root, 'agent/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
// No inherited provider/database/storage/tracing/proxy configuration or real .env.
const baseEnv = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOME']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = raw => createHash('sha256').update(raw).digest('hex');
const constant = content => ({type: 'constant', content});
const ref = (id, field) => ({type: 'ref', content: [id, field]});
const edge = (sourceNodeID, targetNodeID) => ({sourceNodeID, targetNodeID});
const node = (id, type, inputsValues = {}, config = {}) => ({id, type, definitionVersion: 1,
  position: {x: 0, y: 0}, data: {label: id, inputsValues, config}});
const report = {directory: out, schemaVersion: 2, source: 'Synthetic Office fixture; loopback model; isolated SQLite/files', stages: []};
const record = (stage, details = {}) => {
  report.stages.push({stage, time: new Date().toISOString(), ...details});
  console.log(JSON.stringify({stage, ...details}));
};
async function runPython(args) {
  const process = spawn(python, args, {cwd: join(root, 'api'), windowsHide: true,
    env: {...baseEnv, PYTHONUTF8: '1'}, stdio: ['ignore', 'pipe', 'pipe']});
  let output = '';
  process.stdout.on('data', data => { output += data; }); process.stderr.on('data', data => { output += data; });
  await new Promise((resolve, reject) => {
    process.once('error', reject);
    process.once('exit', code => code === 0 ? resolve() : reject(new Error(`Local Python check failed: ${output}`)));
  });
  return output;
}

await mkdir(out, {recursive: true});
let app, localModel, child, logs = '', expectedReference, imageRequestEvidence;
const textPrompt = '请生成一张青绿色纸艺山水海报，留出标题空间。请现在执行生成。';
const editPrompt = '把左上角的标题改成深蓝色，保留纸艺山水的构图';
const chatNode = node('chat-image', 'image.generate', {prompt: constant(textPrompt)},
  {count: 1, size: '2K', preserveReference: false});
let chatToolSequence = 0;
let chatRunRequested = false;
let acceptanceRevision;
let reviewCount = 0;
const tool = (name, args) => ({role: 'assistant', content: '', tool_calls: [{
  id: `local-chat-${++chatToolSequence}`, type: 'function',
  function: {name, arguments: JSON.stringify(args)},
}]});
const queueChatImage = (revision) => {
  chatRunRequested = true;
  return tool('run_nodes', {expected_revision: revision, scope: 'node', node_id: chatNode.id});
};
try {
  await runPython(['test/integration/make-local-fixture.py']);
  localModel = await startLocalModel(join(root, 'api/artifacts/local-fixture/mock-edit.png'), {
    requireImageReference: false,
    onChatRequest(body) {
      const review = deliveryReviewRequest(body);
      if (review) {
        reviewCount++;
        assert.equal(review.images.length, 1);
        assert.equal(review.context.requirements[0].text, textPrompt);
        return visualDecision(review.context.assignments.map(({itemId, checkId}) => ({
          itemId, checkId, verdict: 'passed', findings: ['本地夹具预设的审阅通过结论。'],
        })));
      }
      const {messages} = body;
      const {name: lastTool, content} = latestToolReceipt(messages);
      if (chatRunRequested) {
        if (reviewCount && !lastTool) {
          return tool('update_task_goal', {status: 'completed'});
        }
        if (lastTool === 'run_nodes') assert(JSON.parse(content).runId, content);
        if (lastTool === 'update_task_goal') assert.equal(JSON.parse(content).status, 'completed');
        return {role: 'assistant', content: '已提交生图，完成后可在画布查看。'};
      }
      assert(JSON.stringify(messages).includes(textPrompt), 'Chat model must receive the original request');
      if (!lastTool) return tool('get_latest_task', {});
      if (lastTool === 'get_latest_task') {
        const latest = JSON.parse(content);
        return tool('patch_workflow', {
          expected_revision: latest.revision,
          operations: [{type: 'add_node', node: chatNode}],
        });
      }
      if (lastTool === 'patch_workflow') {
        assert(content.startsWith('Workflow patch saved\n'), content);
        const saved = JSON.parse(content.slice(content.indexOf('\n') + 1));
        acceptanceRevision = saved.revision;
        return tool('read_task_conversation', {});
      }
      if (lastTool === 'read_task_conversation') {
        const source = JSON.parse(content).messages.find(message => message.role === 'user' && message.text === textPrompt);
        assert(source, 'Expected the original persisted requirement');
        return tool('update_task_goal', {acceptance: {
          schemaVersion: 1, revision: 1, sourceMessageIds: [source.id],
          items: [{id: 'poster', description: textPrompt, role: 'final', mediaType: 'image',
            production: 'independent', expectedCount: 1,
            checks: [{id: 'composition', kind: 'visual', scope: 'output', description: '青绿色纸艺山水海报，留出标题空间'}]}],
          bindings: [{itemId: 'poster', nodeId: chatNode.id, output: 'images'}],
        }});
      }
      if (lastTool === 'update_task_goal') {
        assert.equal(JSON.parse(content).acceptance.revision, 1);
        return queueChatImage(acceptanceRevision);
      }
      throw new Error(`Unexpected chat tool result: ${lastTool}`);
    },
    onImageRequest(body) {
      if (expectedReference === null) {
        assert(!body.image?.length, 'Text-only generation must work without an uploaded file');
        assert(body.prompt.includes(textPrompt));
        return;
      }
      assert(expectedReference, 'Image requests require prior explicit source selection');
      assert.equal(body.image.length, 1, 'Select one source, not the entire extracted batch');
      const match = /^data:image\/png;base64,(.+)$/.exec(body.image[0]);
      assert(match, 'The reference must contain actual PNG bytes');
      const sent = Buffer.from(match[1], 'base64');
      assert.deepEqual(sent, expectedReference, 'Selected source bytes must reach the model unchanged');
      imageRequestEvidence = {referenceCount: body.image.length, sha256: digest(sent), size: body.size};
    },
  });
  await writeFile(join(out, 'empty.env'), '');
  const token = randomBytes(24).toString('hex');
  const probe = createTcpServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  app = await createApp({databasePath: join(out, 'business.sqlite'), storagePath: join(out, 'files'),
    agentUrl: `http://127.0.0.1:${port}`, internalToken: token, workerPollIntervalMs: 100, agentTimeoutMs: 120000});
  const address = await app.listen({host: '127.0.0.1', port: 0}); await app.startWorker();
  child = spawn(python, ['-m', 'uvicorn', 'agent.main:app', '--host', '127.0.0.1', '--port', String(port),
    '--log-level', 'warning', '--no-access-log'], {cwd: join(root, 'agent'), windowsHide: true,
    env: {...baseEnv, APP_ENV: 'local', PLATFORM_ENV_FILE: join(out, 'empty.env'), MODELS_ENV_FILE: '',
      VOLCENGINE_API_KEY: 'local-fake-key', ARK_BASE_URL: localModel.url, LANGSMITH_TRACING: 'false', PYTHONUTF8: '1',
      BUSINESS_API_URL: address, INTERNAL_TOKEN: token, LOG_DIR: join(out, 'agent-logs'),
      AGENT_CHECKPOINT_PATH: join(out, 'checkpoint.sqlite'), ...fontEnvironment()}, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
  let processError; child.once('error', error => { processError = error; });
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch {}
    if (ready || child.exitCode !== null || processError) break;
    await pause(500);
  }
  assert(ready, 'Isolated Agent not ready; inspect agent-process.log');
  record('services-ready', {api: address, agentPort: port, model: localModel.url});
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(address + path, {method,
      ...(body === undefined ? {} : {headers: {'content-type': 'application/json'}, body: JSON.stringify(body)})});
    const value = await response.json();
    assert.equal(response.status, 200, `${method} ${path}: ${JSON.stringify(value)}`); return value;
  };
  const task = await request('/api/tasks', 'POST', {title: 'v2 本地业务契约联调',
    requirement: '合成资料测试：选择一张原图，做两种尺寸排版；另测一次有参考图的生成。改一张排版标题后单节点重跑并导出。'});
  report.taskId = task.id; assert.equal(task.graph.schemaVersion, 2);
  const snapshot = () => request(`/api/tasks/${task.id}`);
  const patch = (snap, operations) => request(`/api/tasks/${task.id}/graph`, 'PATCH',
    {expectedRevision: snap.task.revision, operations});
  const file = async id => {
    const response = await fetch(address + `/api/assets/${id}/file`); assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  async function waitRun(taskId, run) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const snap = await request(`/api/tasks/${taskId}`), current = snap.runs.find(item => item.id === run.id);
      if (current && !['queued', 'running'].includes(current.status)) {
        await writeFile(join(out, 'snapshot.json'), JSON.stringify(snap, null, 2));
        assert.equal(current.status, 'succeeded', `Run ${run.id}: ${current.error || current.status}`); return {snap, run};
      }
      await pause(200);
    }
    throw new Error(`Local v2 run timed out: ${run.id}`);
  }
  async function execute(scope, nodeId) {
    const run = await request(`/api/tasks/${task.id}/runs`, 'POST', {operation: 'execute', scope, ...(nodeId ? {nodeId} : {})});
    return waitRun(task.id, run);
  }
  const recordFor = (snap, runId, nodeId) => {
    const result = snap.nodeRuns.find(item => item.runId === runId && item.nodeId === nodeId);
    assert(result, `Missing execution evidence for ${nodeId}`); assert.equal(result.status, 'succeeded'); return result;
  };
  const uploadBody = new FormData();
  uploadBody.append('files', new Blob([await readFile(join(root, 'api/artifacts/local-fixture/本地样例.docx'))],
    {type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}), 'synthetic.docx');
  const response = await fetch(address + `/api/tasks/${task.id}/uploads`, {method: 'POST', body: uploadBody});
  assert.equal(response.status, 200); const upload = await response.json();
  assert.equal(upload.run, undefined, 'v2 upload must not execute automatically');
  let snap = await snapshot(); assert.deepEqual(snap.runs, []);
  assert.deepEqual(snap.task.graph.nodes.map(item => item.type), ['input', 'document.extract']);
  assert.deepEqual(localModel.counts, {chat: 0, image: 0});
  const extractor = snap.task.graph.nodes.find(item => item.type === 'document.extract');
  const extracted = await execute('node', extractor.id); snap = extracted.snap;
  const sourceRefs = recordFor(snap, extracted.run.id, extractor.id).outputs.files;
  assert.equal(sourceRefs.length, 3, 'The synthetic DOCX contains exactly three pictures');
  const chosen = sourceRefs[1]; expectedReference = await file(chosen.assetId);
  await writeFile(join(out, 'selected-source.png'), expectedReference); assert.equal(chosen.mimeType, 'image/png');
  record('upload-and-explicit-extraction', {extractedImages: sourceRefs.length, chosenAssetId: chosen.assetId});

  const select = node('select-photo', 'tool.array.pick', {items: ref(extractor.id, 'files'), index: constant(1)});
  const main = node('layout-main', 'image.layout', {image: ref(select.id, 'value'), title: constant('测试原图排版'),
    caption: constant('保留资料中的红色包装')}, {width: 480, height: 320});
  const sibling = node('layout-sibling', 'image.layout', {image: ref(select.id, 'value'), title: constant('另一张独立排版')},
    {width: 320, height: 480});
  const generated = node('generate-one', 'image.generate', {prompt: constant('合成本地测试，保留选定原图的红色包装'),
    references: constant([chosen])}, {count: 1, size: '2K', preserveReference: true});
  const edges = [...snap.task.graph.edges, edge(extractor.id, select.id), edge(select.id, main.id),
    edge(select.id, sibling.id), edge(extractor.id, generated.id)];
  await patch(snap, [select, main, sibling, generated].map(value => ({type: 'add_node', node: value}))
    .concat({type: 'set_edges', edges}));
  const first = await execute('all'); snap = first.snap;
  const mainBefore = recordFor(snap, first.run.id, main.id), siblingRun = recordFor(snap, first.run.id, sibling.id);
  const generatedRun = recordFor(snap, first.run.id, generated.id);
  assert.equal(mainBefore.inputs.image.assetId, chosen.assetId); assert.deepEqual(generatedRun.inputs.references, [chosen]);
  assert.deepEqual(localModel.counts, {chat: 0, image: 1}); assert(imageRequestEvidence);
  const generatedAsset = snap.assets.find(item => item.id === generatedRun.outputs.images[0].assetId);
  assert.deepEqual(generatedAsset.metadata.referenceAssets,
    [{assetId: chosen.assetId, version: chosen.version ?? null, sha256: digest(expectedReference)}]);
  assert.equal(snap.assets.filter(item => item.kind === 'extracted').length, 3, 'Cached extraction must not duplicate files');
  const originalLayout = await file(mainBefore.outputs.images[0].assetId);
  await writeFile(join(out, 'layout-before.png'), originalLayout);
  await writeFile(join(out, 'layout-sibling.png'), await file(siblingRun.outputs.images[0].assetId));
  record('bound-v2-delivery', {layoutImages: 2, generatedImages: 1, ...imageRequestEvidence});

  const unchangedAssets = snap.assets.map(item => item.id);
  await patch(snap, [{type: 'update_node', id: main.id,
    data: {inputsValues: {...main.data.inputsValues, title: constant('修改后的原图标题')}}}]);
  const rerun = await execute('node', main.id); snap = rerun.snap;
  const mainAfter = recordFor(snap, rerun.run.id, main.id);
  assert.equal(mainAfter.inputs.title, '修改后的原图标题'); assert.equal(mainAfter.inputs.image.assetId, chosen.assetId);
  assert.notEqual(mainAfter.outputs.images[0].assetId, mainBefore.outputs.images[0].assetId);
  assert.equal(mainAfter.outputs.images[0].version, mainBefore.outputs.images[0].version + 1);
  assert.equal(snap.assets.length, unchangedAssets.length + 1);
  assert(unchangedAssets.every(id => snap.assets.some(item => item.id === id)), 'Keep all earlier assets');
  assert(!snap.nodeRuns.some(item => item.runId === rerun.run.id && [sibling.id, generated.id].includes(item.nodeId)));
  assert.deepEqual(localModel.counts, {chat: 0, image: 1}, 'Layout text edits must not call image generation again');
  assert.deepEqual(await file(mainBefore.outputs.images[0].assetId), originalLayout);
  const revisedLayout = await file(mainAfter.outputs.images[0].assetId);
  assert.notEqual(digest(revisedLayout), digest(originalLayout), 'The changed title must change the output');
  await writeFile(join(out, 'layout-after.png'), revisedLayout);
  record('single-layout-rerun', {newAssetId: mainAfter.outputs.images[0].assetId, preservedSibling: siblingRun.outputs.images[0].assetId});

  const selected = [mainAfter.outputs.images[0], siblingRun.outputs.images[0], generatedRun.outputs.images[0]];
  const delivery = node('delivery-files', 'input', {files: constant(selected)});
  const exporter = node('export-selected', 'tool.export', {files: ref(delivery.id, 'files'), text: constant('合成本地联调配套文案')});
  await patch(snap, [{type: 'add_node', node: delivery}, {type: 'add_node', node: exporter},
    {type: 'set_edges', edges: [...edges, edge(delivery.id, exporter.id)]}]);
  const exported = await execute('node', exporter.id); snap = exported.snap;
  const exportRun = recordFor(snap, exported.run.id, exporter.id); assert.deepEqual(exportRun.inputs.files, selected);
  await writeFile(join(out, 'delivery.zip'), await file(exportRun.outputs.file.assetId));
  await writeFile(join(out, 'expected-manifest.json'), JSON.stringify(selected));
  await runPython(['-c', `import io,json,sys,zipfile
from pathlib import Path
from PIL import Image,ImageChops
from docx import Document
root=Path(sys.argv[1])
before=Image.open(root/'layout-before.png'); after=Image.open(root/'layout-after.png')
assert before.size==after.size==(480,320)
assert Image.open(root/'layout-sibling.png').size==(320,480)
assert ImageChops.difference(before.crop((0,60,480,320)),after.crop((0,60,480,320))).getbbox() is None
source=Image.open(root/'selected-source.png').convert('RGB')
assert after.convert('RGB').getpixel((240,200))==source.getpixel((320,330))
with zipfile.ZipFile(root/'delivery.zip') as archive:
 names=archive.namelist()
 assert len(names)==5,names
 assert len([n for n in names if n.endswith('.png')])==3
 assert json.loads(archive.read('来源与版本.json'))==json.loads((root/'expected-manifest.json').read_text())
 doc=Document(io.BytesIO(archive.read('配套文案.docx')))
 assert any('合成本地联调配套文案' in p.text for p in doc.paragraphs)
print('PNG geometry, original pixels, changed-title scope and ZIP manifest verified')`, out]);
  assert.deepEqual(localModel.counts, {chat: 0, image: 1});
  assert(snap.assets.every(asset => asset.metadata.storage?.sha256?.length === 64));
  for (const run of snap.runs) {
    const {events} = await request(`/api/runs/${run.id}/events`);
    assert.deepEqual(events.map(event => event.status), ['queued', 'running', 'succeeded']);
  }
  const history = await request(`/api/tasks/${task.id}/history`);
  assert.equal(history.revisions.length, snap.task.revision + 1);
  assert.equal((await request(`/api/tasks/${task.id}/history/0`)).task.graph.nodes.length, 0);
  record('export-and-history-verified', {selectedImages: selected.length, runs: snap.runs.length, revisions: history.revisions.length});

  const newTask = await request('/api/tasks', 'POST', {title: '文字生图并修改', requirement: textPrompt});
  expectedReference = null;
  const {run: chat} = await request(`/api/tasks/${newTask.id}/chat`, 'POST', {message: textPrompt, nodeIds: []});
  const chatResult = await waitRun(newTask.id, chat);
  const generation = chatResult.snap.runs.find(item => item.operation === 'execute' && item.nodeId === chatNode.id);
  assert(generation, 'Chat must queue execution on the canvas');
  const generatedFromChat = await waitRun(newTask.id, generation);
  const original = recordFor(generatedFromChat.snap, generation.id, chatNode.id).outputs.images[0];
  expectedReference = await file(original.assetId);
  assert.equal(localModel.counts.image, 2);
  record('text-to-image', {modelReplies: localModel.counts.chat, assetId: original.assetId});

  const edit = node('edit-selected', 'image.edit', {image: constant(original), prompt: constant(editPrompt)},
    {size: '2K', preserveReference: true});
  const continuation = (await request(`/api/tasks/${newTask.id}`)).runs.find(item => item.operation === 'resume');
  assert(continuation, 'Image execution must trigger an authoritative continuation');
  const beforeEdit = (await waitRun(newTask.id, continuation)).snap;
  const reviewed = await request(`/api/tasks/${newTask.id}/workspace`);
  assert.equal(reviewed.delivery.status, 'ready');
  assert.equal(reviewed.delivery.session.status, 'ready');
  assert.equal(reviewed.delivery.session.observations.length, 1);
  assert.equal(reviewCount, 1);
  assert.equal(reviewed.goal.status, 'completed');
  record('authoritative-image-review', {attempt: reviewed.delivery.session.attempt, batches: reviewCount});
  await request(`/api/tasks/${newTask.id}/graph`, 'PATCH', {
    expectedRevision: beforeEdit.task.revision, operations: [{type: 'add_node', node: edit}],
  });
  const editRun = await request(`/api/tasks/${newTask.id}/runs`, 'POST', {
    operation: 'execute', scope: 'node', nodeId: edit.id,
  });
  const edited = await waitRun(newTask.id, editRun);
  const editRecord = recordFor(edited.snap, editRun.id, edit.id);
  assert.equal(editRecord.inputs.prompt, editPrompt);
  assert.deepEqual(editRecord.inputs.image, original);
  assert.notEqual(editRecord.outputs.images[0].assetId, original.assetId);
  assert.deepEqual(await file(original.assetId), expectedReference);
  assert.equal(localModel.counts.image, 3);
  assert.deepEqual(localModel.failures, []);
  record('edit-generated-image', {originalAssetId: original.assetId, editedAssetId: editRecord.outputs.images[0].assetId});
  report.modelRequests = localModel.counts; report.status = 'passed';
} catch (error) {
  report.status = 'failed'; report.error = error.message; console.error(error.message); process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    child.kill(); await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(5000)]);
  }
  await app?.close(); await localModel?.close();
  await writeFile(join(out, 'agent-process.log'), logs);
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Report: ${out}`);
}
