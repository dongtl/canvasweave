import test from 'node:test';
import assert from 'node:assert/strict';
import {arrangeCanvas, canvasNodeSize, findNodePosition} from '../src/canvas-layout.js';
import {applyOperations} from '../src/domain.js';
import type {Task, Workflow, WorkflowNode} from '../src/contracts.js';
import {canvasFixture, slot} from './helpers/canvas.js';

const node = (id: string, x = 40, y = 40, data: Partial<WorkflowNode['data']> = {}): WorkflowNode => ({
  id, type: 'output', position: {x, y}, data: {label: id, ...data},
});
const edge = (sourceNodeID: string, targetNodeID: string) => ({sourceNodeID, targetNodeID});
const graph = (nodes: WorkflowNode[], edges: Workflow['edges'] = []): Workflow => ({schemaVersion: 2, nodes, edges});
const task = (graph: Workflow): Task => ({
  id: 'layout', title: '测试', requirement: '', revision: 0, messages: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', graph,
});

test('arrange uses measured dimensions, preserves graph data and groups connected branches', () => {
  const before = graph([
    node('root'), node('lower', 20, 60), node('upper', 20, 50),
    node('join', 10, 30, {inputsValues: {value: {type: 'ref', content: ['lower', 'value']}}}),
    node('hidden', 0, 0, {canvasRole: 'candidate', canvasTarget: '["root","images",0]'}),
    node('independent', 40, 70),
  ], [edge('root', 'lower'), edge('root', 'upper'), edge('upper', 'join')]);
  const unchanged = structuredClone(before);
  const sizes = new Map([['root', {width: 520, height: 640}], ['upper', {width: 400, height: 920}]]);
  const arranged = arrangeCanvas(before, sizes);
  const [root, lower, upper, join, hidden, independent] = arranged.nodes;
  assert.deepEqual(before, unchanged);
  assert.deepEqual(arranged.nodes.map(n => n.data), before.nodes.map(n => n.data));
  assert.strictEqual(arranged.edges, before.edges);
  assert.equal(lower.position.x, upper.position.x);
  assert.ok(upper.position.x > root.position.x + 520);
  assert.ok(lower.position.y > upper.position.y + 920);
  assert.ok(join.position.x > upper.position.x + 400);
  assert.equal(hidden.position.x, lower.position.x);
  assert.ok(independent.position.y > lower.position.y + 360 || independent.position.x > join.position.x + 320);
  assert.deepEqual(arrangeCanvas(before, sizes), arranged);
  assert.deepEqual(arrangeCanvas(arranged, sizes), arranged);
});

test('independent components share screen width without changing their dependency columns', () => {
  const dimensions = [
    ['scan', 396], ['extract', 710], ['compose', 405], ['final', 390],
    ['fork', 395], ['variant', 420], ['merged', 395], ['preview', 210],
    ['reference', 393], ['spare', 388],
  ] as const;
  const sizes = new Map(dimensions.map(([id, height]) => [id, {width: 316, height}]));
  const before = graph(dimensions.map(([id], index) => node(id, index % 2 ? -20 : 20, index * 10)), [
    edge('scan', 'extract'), edge('extract', 'compose'), edge('compose', 'final'),
    edge('fork', 'merged'), edge('variant', 'merged'), edge('merged', 'preview'),
  ]);
  const original = structuredClone(before);
  const viewport = {width: 1156, height: 850};
  const arranged = arrangeCanvas(before, sizes, viewport);
  const boxes = arranged.nodes.map(({id, position}) => ({id, ...position, ...sizes.get(id as typeof dimensions[number][0])!}));
  for (const [index, box] of boxes.entries()) {
    for (const other of boxes.slice(index + 1)) {
      assert.ok(box.x + box.width <= other.x || other.x + other.width <= box.x ||
        box.y + box.height <= other.y || other.y + other.height <= box.y, box.id + ' overlaps ' + other.id);
    }
  }
  const boundsWidth = Math.max(...boxes.map(box => box.x + box.width)) - Math.min(...boxes.map(box => box.x));
  const boundsHeight = Math.max(...boxes.map(box => box.y + box.height)) - Math.min(...boxes.map(box => box.y));
  const scale = Math.min(viewport.width / (boundsWidth + 60), viewport.height / (boundsHeight + 60));
  const verticalScale = viewport.height / (710 + (395 + 48 + 420) + 393 + 388 + 3 * 96 + 60);
  assert.ok(scale > verticalScale * 1.4 && scale * 316 >= 140, `fit ${scale}, vertical ${verticalScale}`);
  assert.deepEqual(before, original);
  assert.deepEqual(arranged.nodes.map(item => item.data), before.nodes.map(item => item.data));
  assert.strictEqual(arranged.edges, before.edges);
  const byId = new Map(boxes.map(box => [box.id, box]));
  for (const {sourceNodeID, targetNodeID} of before.edges) {
    const source = byId.get(sourceNodeID)!;
    assert.ok(source.x + source.width < byId.get(targetNodeID)!.x);
  }
  assert.equal(byId.get('fork')!.x, byId.get('variant')!.x);
  assert.ok(byId.get('fork')!.y < byId.get('variant')!.y);
  assert.deepEqual(arrangeCanvas(arranged, sizes, viewport), arranged);
});

test('packing adapts to wide and portrait viewports and stays finite at the graph limit', () => {
  const before = graph(Array.from({length: 500}, (_, index) => node('independent-' + index)));
  const wide = arrangeCanvas(before, undefined, {width: 1600, height: 500});
  const portrait = arrangeCanvas(before, undefined, {width: 500, height: 1600});
  const extent = (workflow: Workflow, axis: 'x' | 'y') => Math.max(...workflow.nodes.map(item => item.position[axis]));
  assert.equal(wide.nodes.length, 500);
  assert.ok([...wide.nodes, ...portrait.nodes].every(item => Number.isFinite(item.position.x) && Number.isFinite(item.position.y)));
  assert.ok(extent(wide, 'x') > extent(portrait, 'x'));
  assert.ok(extent(wide, 'y') < extent(portrait, 'y'));
  assert.deepEqual(arrangeCanvas(wide, undefined, {width: 1600, height: 500}), wide);
});

test('arrange handles collections, templates, missing endpoints, cycles and an empty graph', () => {
  const before = graph([
    node('a'), node('b'), node('c', 0, 0, {inputsValues: {value: {type: 'collection', content: [{type: 'ref', content: ['d', 'value']}]}}}),
    node('d', 0, 0, {inputsValues: {value: {type: 'template', content: '{{ b.output }}'}}}),
  ], [edge('a', 'b'), edge('b', 'a'), edge('missing', 'c'), edge('c', 'gone')]);
  const [a,b,c,d] = arrangeCanvas(before).nodes;
  assert.ok([a,b,c,d].every(n => Number.isFinite(n.position.x) && Number.isFinite(n.position.y)));
  assert.ok(c.position.x > d.position.x && d.position.x > b.position.x);
  assert.deepEqual(arrangeCanvas(graph([])), graph([]));
});

test('insert looks near the viewport or right of the source and never shifts old cards', () => {
  const source = node('source', 85, 250);
  const before = graph([source]);
  const viewport = {x: 3500, y: -2000, width: 1000, height: 700};
  const noSource = findNodePosition(before, {viewport});
  assert.ok(noSource.x >= viewport.x && noSource.x < viewport.x + viewport.width);
  assert.ok(noSource.y >= viewport.y && noSource.y < viewport.y + viewport.height);
  const measurements = new Map([['source', {width: 580, height: 700}]]);
  let current = before;
  for (let i = 0; i < 5; i++) {
    const position = findNodePosition(current, {sourceIds: ['source'], measurements});
    assert.ok(position.x > source.position.x + 580);
    for (const old of current.nodes.slice(1))
      assert.ok(Math.abs(position.x - old.position.x) >= 320 || Math.abs(position.y - old.position.y) >= 360);
    current = graph([...current.nodes, {...node('added-' + i), position}]);
  }
  assert.deepEqual(current.nodes[0], source);
  assert.deepEqual(findNodePosition(before, {position: {x: 405, y: 250}}), {x: 405, y: 250});
});

test('Agent-compatible add_node avoids occupied default coordinates; explicit placement and update_node retain intent', () => {
  const original = task(graph([node('a')]));
  const added = applyOperations(original, [{type: 'add_node', node: node('b')}]);
  assert.deepEqual(added.graph.nodes[0], original.graph.nodes[0]);
  assert.notDeepEqual(added.graph.nodes[1].position, original.graph.nodes[0].position);
  const explicit = node('c', -850, 34);
  const moved = applyOperations(added, [{type: 'add_node', node: explicit}, {type: 'update_node', id: 'b', position: original.graph.nodes[0].position}]);
  assert.deepEqual(moved.graph.nodes[2].position, explicit.position);
  assert.deepEqual(moved.graph.nodes[1].position, moved.graph.nodes[0].position);
});

test('set_positions atomically checks every node even when a remote position-only edit is revision-compatible', async t => {
  const fixture = await canvasFixture(t);
  const original = fixture.task;
  const arranged = arrangeCanvas(original.graph);
  const positions = (from: Workflow, to: Workflow) => to.nodes.map(n => ({
    id: n.id, expectedPosition: from.nodes.find(old => old.id === n.id)!.position, position: n.position,
  }));
  const patch = (expectedRevision: number, operations: unknown) => fixture.app.inject({
    method: 'PATCH', url: '/api/tasks/project/graph', payload: {expectedRevision, operations},
  });
  const applied = await patch(0, [{type: 'set_positions', positions: positions(original.graph, arranged)}]);
  assert.equal(applied.statusCode, 200, applied.body);
  const saved = applied.json<Task>();
  assert.deepEqual(saved.graph, arranged);
  assert.equal((await fixture.app.store.workspace('project')).semanticRevision, 0);
  assert.equal((await fixture.app.store.workspace('project')).layoutRevision, 1);
  const manual = await patch(saved.revision, [{type: 'update_node', id: 'src', position: {x: 999, y: 666}}]);
  assert.equal(manual.statusCode, 200, manual.body);
  const stale = await patch(saved.revision, [{type: 'set_positions', positions: positions(arranged, original.graph)}]);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'LAYOUT_CONFLICT');
  assert.deepEqual((await fixture.app.store.getTask('project'))!.graph, manual.json<Task>().graph);
});

test('two candidate requests use different free positions without moving their source', async t => {
  const fixture = await canvasFixture(t);
  const edit = (requestId: string, expectedRevision: number) => fixture.call(
    'POST', '/canvas-images/' + encodeURIComponent(slot) + '/edit',
    {requestId, expectedRevision, baseAssetId: 'one', prompt: '测试修改'},
  );
  const first = await edit('layout-edit-1', 0);
  await fixture.app.store.claimRun(first.run.id);
  await fixture.app.store.finishRun(first.run.id, 'failed');
  const before = (await fixture.app.store.getTask('project'))!;
  const second = await edit('layout-edit-2', before.revision);
  assert.deepEqual(second.task.graph.nodes.slice(0, -1), before.graph.nodes);
  const a = before.graph.nodes.find(n => n.id === first.nodeId)!;
  const b = second.task.graph.nodes.find((n: WorkflowNode) => n.id === second.nodeId)!;
  assert.ok(a.position.x >= 320 && b.position.x >= 320);
  assert.ok(Math.abs(a.position.x - b.position.x) >= 320 || Math.abs(a.position.y - b.position.y) >= 360);
});

test('two eight-image uploads reserve the initial card height without moving the first batch', async t => {
  const fixture = await canvasFixture(t);
  await fixture.app.store.createTask(task(graph([])));
  const upload = async (batch: number) => {
    const boundary = 'layout-image-batch';
    const payload = Buffer.concat([
      ...Array.from({length: 8}, (_, i) => [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${batch}-${i}.png"\r\nContent-Type: image/png\r\n\r\n`),
        fixture.png, Buffer.from('\r\n'),
      ]).flat(),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    const result = await fixture.app.inject({method: 'POST', url: '/api/tasks/layout/uploads',
      headers: {'content-type': `multipart/form-data; boundary=${boundary}`}, payload});
    assert.equal(result.statusCode, 200, result.body);
    return result.json<{assets: unknown[]; task: Task}>();
  };
  const first = await upload(1);
  const second = await upload(2);
  assert.equal(first.assets.length + second.assets.length, 16);
  assert.deepEqual(second.task.graph.nodes.slice(0, 2), first.task.graph.nodes);
  // Previews now stop at two rows. Keep the parser outside that bounded card.
  const [input, , , parser] = second.task.graph.nodes;
  assert.ok(
    Math.abs(input.position.x - parser.position.x) >= 316 ||
    parser.position.y >= input.position.y + canvasNodeSize(input).height ||
    parser.position.y + 220 <= input.position.y,
    JSON.stringify([input.position, parser.position]),
  );
});

test('existing input nodes with legacy IDs or untyped AssetRefs reserve possible image rows', () => {
  const ids = Array.from({length: 8}, (_, i) => 'file-' + i);
  const input = (data: Partial<WorkflowNode['data']>) => ({...node('source', 0, 0, data), type: 'input'});
  for (const data of [
    {config: {assetIds: ids}},
    {inputsValues: {files: {type: 'constant' as const, content: ids.map(assetId => ({assetId}))}}},
  ]) {
    const size=canvasNodeSize(input(data));
    assert.ok(size.height>=500&&size.height<673);
    assert.deepEqual(size,canvasNodeSize(input({config:{assetIds:ids.slice(0,4)}})));
  }
  const documents = {inputsValues: {files: {type: 'constant' as const, content: ids.map(assetId => ({assetId, mimeType: 'application/pdf'}))}}};
  assert.equal(canvasNodeSize(input(documents)).height, canvasNodeSize(input({})).height);
});

test('document extraction reserves room for the bounded image gallery even without a count setting',()=>{
  assert.ok(canvasNodeSize({...node('extract'),type:'document.extract'}).height>=500);
});

test('canvas execution keeps an old position-only revision valid and rejects changed input text', async t => {
  const fixture = await canvasFixture(t);
  const text = {...node('text'), type: 'input', data: {label: 'test text', inputsValues: {text: {type: 'constant' as const, content: 'original text'}}}};
  const makeImage = (id: string) => ({...node(id, -1000, 400), type: 'image.generate',
    data: {label: id, inputsValues: {prompt: {type: 'ref' as const, content: ['text', 'text']}}}});
  const change = (revision: number, operations: unknown[]) => fixture.app.store.updateTask('project', revision, current => applyOperations(current, operations));
  const admittedRevision = (await change(0, [{type: 'add_node', node: text}])).revision;
  const moved = await change(admittedRevision, [{type: 'update_node', id: text.id, position: {x: -700, y: 100}}]);
  const input = (id: string, expectedRevision: number) => ({
    requestId: id, expectedRevision, run: true, expectedImages: [], node: makeImage(id), edges: [edge('text', id)],
  });
  const admitted = await fixture.call('POST', '/canvas-operations', input('layout-only', admittedRevision));
  assert.equal((await fixture.app.store.getSnapshot(admitted.run.id))?.reuseOutputs?.text.text, 'original text');
  assert.equal(admitted.task.revision, moved.revision + 1);
  const changed = await change(admitted.task.revision, [{type: 'update_node', id: text.id,
    data: {inputsValues: {text: {type: 'constant', content: 'replacement text'}}}}]);
  const rejected = await fixture.call('POST', '/canvas-operations', input('changed-input', admitted.task.revision), 409);
  assert.equal(rejected.error.code, 'REVISION_CONFLICT');
  assert.deepEqual((await fixture.app.store.getTask('project'))?.graph, changed.graph);
});
