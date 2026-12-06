import { test } from "node:test";
import assert from "node:assert/strict";
import {
  toFlow,
  fromFlow,
  diffGraph,
  resolveResult,
  mergeGraph,
  continueDraft,
  instantiateWorkflow,
  nodeFieldChanges,
  mergeNodeEdit,
} from "../src/graph.ts";
import { planNodeDeletion } from "../src/node-delete.ts";

test("节点表单只保存用户改动的字段，保留助手同时改动的提示词", () => {
  const baseline = { label: "a", prompt: "P0", feedback: "" };
  const changes = nodeFieldChanges(baseline, {
    ...baseline,
    feedback: "改背景",
  });
  assert.deepEqual(changes, { feedback: "改背景" });
  assert.deepEqual(
    mergeNodeEdit(baseline, { ...baseline, prompt: "P1" }, changes),
    changes
  );
  assert.throws(
    () =>
      mergeNodeEdit(baseline, { ...baseline, prompt: "P1" }, { prompt: "P2" }),
    /冲突/
  );
});

const graph = {
  nodes: [
    {
      id: "image-1",
      type: "image",
      position: { x: 40, y: 80 },
      data: { label: "产品图", prompt: "保留红色", assetId: "new" },
    },
  ],
  edges: [],
};

test("编辑器转换不丢失节点参数、位置和关联资产", () => {
  assert.deepEqual(fromFlow(toFlow(graph)), graph);
});

test('derived source relationships display alongside execution edges but never enter a saved graph',()=>{
 const workflow={schemaVersion:2,nodes:[...graph.nodes,{...graph.nodes[0],id:'source'},{...graph.nodes[0],id:'input'}],edges:[{id:'execution-1',sourceNodeID:'input',targetNodeID:'source'}]};
 const relationships=[{id:'source:fixed-image',kind:'source',sourceNodeID:'source',targetNodeID:'image-1',inputName:'references',assetRefs:[{assetId:'reference',version:3}],readOnly:true}];
 const rendered=toFlow(workflow,relationships);
 assert.deepEqual(rendered.edges.map(edge=>edge.id),['execution-1','source:fixed-image']);
 assert.deepEqual(fromFlow(rendered,workflow),workflow);
 assert.deepEqual(fromFlow(toFlow(workflow)),workflow,'old snapshots with no relationships remain editable');
});

test('a direct execution edge remains the only editable line for a node pair with a material source',()=>{
 const workflow={schemaVersion:2,nodes:[...graph.nodes,{...graph.nodes[0],id:'source'}],edges:[{id:'execution-1',sourceNodeID:'source',targetNodeID:'image-1'}]};
 const relationships=[{id:'source:overlap',kind:'source',sourceNodeID:'source',targetNodeID:'image-1',inputName:'references',assetRefs:[{assetId:'a',version:1}],readOnly:true}];
 const before=JSON.stringify(relationships);
 assert.deepEqual(toFlow(workflow,relationships).edges,workflow.edges);
 assert.equal(JSON.stringify(relationships),before,'source binding details remain available in the projection');
 const disconnected={...workflow,edges:[]};
 assert.equal(toFlow(disconnected,relationships).edges[0].id,'source:overlap','after unlinking execution, the configured fixed source remains visible');
});

test('source line removal or reconnection cannot become scheduling mutations or delete its real input binding',()=>{
 const original={schemaVersion:2,nodes:graph.nodes,edges:[]};
 const contaminated={...structuredClone(original),edges:[{id:'source:fixed-image',sourceNodeID:'image-1',targetNodeID:'other',data:{canvasSourceId:'source:fixed-image'}}]};
 assert.deepEqual(diffGraph(original,contaminated),[]);
 const flow=toFlow(original);
 flow.edges.push({id:'source:fixed-image',sourceNodeID:'image-1',targetNodeID:'other',data:{canvasSourceId:'source:fixed-image'}});
 flow.nodes[0].data.prompt='新的完整提示词';
 const edited=fromFlow(flow,original);
 assert.deepEqual(diffGraph(original,edited),[{type:'update_node',id:'image-1',data:{prompt:'新的完整提示词'}}]);
});

test('legacy execution ids beginning with source retain their condition ports and survive unrelated edge edits',()=>{
 const workflow={schemaVersion:2,nodes:[{...graph.nodes[0],id:'branch',type:'condition'},graph.nodes[0],{...graph.nodes[0],id:'other'}],edges:[
  {id:'source:manual',sourceNodeID:'branch',sourcePortID:'true',targetNodeID:'image-1',targetPortID:'input'},
  {id:'other-edge',sourceNodeID:'image-1',targetNodeID:'other'}
 ]};
 const rendered=toFlow(workflow);
 assert.deepEqual(rendered.edges,workflow.edges);
 assert.deepEqual(fromFlow(rendered,workflow),workflow);
 const serialized=structuredClone(rendered);
 delete serialized.edges[0].id;
 assert.deepEqual(fromFlow(serialized,workflow),workflow,'FlowGram id omission does not change a legacy branch edge');
 const changed=structuredClone(workflow);changed.edges.pop();
 assert.deepEqual(diffGraph(workflow,changed),[{type:'set_edges',edges:[workflow.edges[0]]}]);
});

test('FlowGram line metadata cannot leak source edges when its serializer omits line ids',()=>{
 const original={schemaVersion:2,nodes:graph.nodes,edges:[{id:'execution-id',sourceNodeID:'source',targetNodeID:'image-1'}]};
 const serialized=toFlow(original);
 delete serialized.edges[0].id;
 serialized.edges.push({sourceNodeID:'source',targetNodeID:'image-1',data:{canvasSourceId:'source:fixed'}});
 assert.deepEqual(fromFlow(serialized,original),original);
 assert.deepEqual(diffGraph(original,fromFlow(serialized,original)),[],'reading source lines cannot create a no-op execution-edge save');
});

test("复制集合时重映射来源并清除跨任务素材，保留常量文本", () => {
  const value = { type: "collection", content: [
    { type: "ref", content: ["image-1", "images", "0"] },
    { type: "constant", content: { assetId: "old-task" } },
    { type: "constant", content: "{{image-1.images}}" },
  ] };
  const template = { schemaVersion: 2, nodes: [
    ...graph.nodes,
    { id: "target", type: "image.grid", position: { x: 0, y: 0 }, data: { label: "目标", inputsValues: { images: value } } },
  ], edges: [{ sourceNodeID: "image-1", targetNodeID: "target" }] };
  assert.deepEqual(fromFlow(toFlow(template)), template);
  assert.deepEqual(instantiateWorkflow(template, "copy").nodes[1].data.inputsValues.images, {
    type: "collection", content: [
      { type: "ref", content: ["copy-image-1", "images", "0"] },
      { type: "constant", content: "{{image-1.images}}" },
    ],
  });
  const deletion = planNodeDeletion(template, ["image-1"]);
  assert.deepEqual(deletion.affected, [{ id: "target", label: "目标", fields: ["inputsValues.images"] }]);
});

test("拖动节点只生成位置更新，不覆盖图片或提示词", () => {
  const changed = structuredClone(graph);
  changed.nodes[0].position.x = 200;
  assert.deepEqual(diffGraph(graph, changed), [
    { type: "update_node", id: "image-1", position: { x: 200, y: 80 } },
  ]);
});

test("连线和参数修改形成可校验的局部操作", () => {
  const changed = structuredClone(graph);
  changed.nodes[0].data.prompt = "浅色背景";
  const operations = diffGraph(graph, changed);
  assert.equal(operations.length, 1);
  assert.deepEqual(operations[0], {
    type: "update_node",
    id: "image-1",
    data: { prompt: "浅色背景" },
  });
});

test("旧消息定位旧资产，即使节点当前使用新版本", () => {
  const assets = [
    { id: "old", nodeId: "image-1", version: 1 },
    { id: "new", nodeId: "image-1", version: 2 },
  ];
  assert.equal(
    resolveResult(
      { assetId: "old", nodeId: "image-1", version: 1 },
      assets,
      graph
    ).asset.id,
    "old"
  );
});

test("历史节点被删除时保留资产查看能力，不定位无关节点", () => {
  const result = resolveResult(
    { assetId: "old", nodeId: "removed", version: 1 },
    [{ id: "old", nodeId: "removed", version: 1 }],
    graph
  );
  assert.equal(result.node, undefined);
  assert.equal(result.asset.id, "old");
});

test("人工拖动与Agent更新图片并发时保留双方不冲突的变化", () => {
  const local = structuredClone(graph),
    remote = structuredClone(graph);
  local.nodes[0].position.x = 200;
  remote.nodes[0].data.assetId = "version-3";
  const result = mergeGraph(graph, local, remote);
  assert.equal(result.nodes[0].position.x, 200);
  assert.equal(result.nodes[0].data.assetId, "version-3");
});

test("同一提示词发生冲突时拒绝自动覆盖", () => {
  const local = structuredClone(graph),
    remote = structuredClone(graph);
  local.nodes[0].data.prompt = "浅色";
  remote.nodes[0].data.prompt = "深色";
  assert.throws(() => mergeGraph(graph, local, remote), /冲突/);
});

test("保存等待期间继续拖动，下一次保存以刚成功的版本为基准", () => {
  const sent = structuredClone(graph),
    newer = structuredClone(graph),
    saved = structuredClone(graph);
  sent.nodes[0].position.x = 100;
  newer.nodes[0].position.x = 200;
  saved.nodes[0].position.x = 100;
  saved.nodes[0].data.assetId = "agent-result";
  const pending = continueDraft(sent, newer, saved);
  assert.equal(pending.nodes[0].position.x, 200);
  assert.equal(pending.nodes[0].data.assetId, "agent-result");
  assert.deepEqual(diffGraph(saved, pending), [
    { type: "update_node", id: "image-1", position: { x: 200, y: 80 } },
  ]);
});

test("加载工作流保留步骤和提示词，清除上一任务的事实与结果引用", () => {
  const template = structuredClone(graph);
  Object.assign(template.nodes[0].data, {
    sourceIds: ["old-source"],
    facts: [{ claim: "旧客户能力" }],
    title: "旧客户",
    caption: "旧卖点",
    postText: "旧文案",
    evidence: [{ sourceId: "old-source" }],
    repairRegion: { x: 0, y: 0, width: 1, height: 1 },
  });
  const loaded = instantiateWorkflow(template, "new");
  assert.equal(loaded.nodes[0].id, "new-image-1");
  assert.equal(loaded.nodes[0].data.prompt, "保留红色");
  for (const key of [
    "assetId",
    "facts",
    "title",
    "caption",
    "postText",
    "evidence",
    "repairRegion",
  ])
    assert.equal(loaded.nodes[0].data[key], undefined);
  assert.deepEqual(loaded.nodes[0].data.sourceIds, []);
  assert.equal(loaded.nodes[0].data.needsRebind, true);
});

test("通用图转换保留版本、端口与边ID", () => {
  const input = {
    schemaVersion: 2,
    nodes: [
      {
        id: "branch",
        type: "condition",
        definitionVersion: 1,
        position: { x: 0, y: 0 },
        data: {
          label: "条件",
          config: {},
          inputsValues: { value: { type: "constant", content: true } },
        },
      },
    ],
    edges: [
      {
        id: "edge1",
        sourceNodeID: "branch",
        targetNodeID: "next",
        sourcePortID: "true",
        targetPortID: "input",
      },
    ],
  };
  assert.deepEqual(fromFlow(toFlow(input)), input);
});
test("不能静默丢弃不受当前操作协议支持的版本变更", () => {
  const before = { schemaVersion: 2, ...structuredClone(graph) };
  const after = structuredClone(before);
  after.nodes[0].definitionVersion = 2;
  assert.throws(() => diffGraph(before, after), /版本/);
  assert.throws(
    () => diffGraph(before, { ...before, schemaVersion: 1 }),
    /版本/
  );
});

test("删除节点字段产生unsetData并与独立远端修改合并", () => {
  const base = structuredClone(graph),
    local = structuredClone(graph),
    remote = structuredClone(graph);
  delete local.nodes[0].data.prompt;
  remote.nodes[0].data.assetId = "latest";
  assert.deepEqual(diffGraph(base, local), [
    { type: "update_node", id: "image-1", unsetData: ["prompt"] },
  ]);
  const merged = mergeGraph(base, local, remote);
  assert.equal("prompt" in merged.nodes[0].data, false);
  assert.equal(merged.nodes[0].data.assetId, "latest");
  remote.nodes[0].data.prompt = "changed";
  assert.throws(() => mergeGraph(base, local, remote), /冲突/);
});

test("复制通用图保留配置、重映射引用和模板，并清除跨任务素材", () => {
  const template = {
    schemaVersion: 2,
    nodes: [
      {
        id: "input",
        type: "input",
        definitionVersion: 1,
        position: { x: 0, y: 0 },
        data: {
          label: "输入",
          config: { text: "hello", assetIds: ["old-file"] },
        },
      },
      {
        id: "custom",
        type: "image.edit",
        definitionVersion: 3,
        position: { x: 100, y: 0 },
        data: {
          label: "编辑",
          config: { style: { color: "blue" }, template: "{{input.text}}" },
          inputsValues: {
            prompt: { type: "template", content: "改为{{input.text}}" },
            image: { type: "ref", content: ["input", "files", "0"] },
            extra: { type: "constant", content: { assetId: "old-image" } },
            count: { type: "constant", content: 7 },
          },
          assetId: "old-output",
          outputs: { images: ["old-output"] },
        },
      },
    ],
    edges: [
      {
        id: "e",
        sourceNodeID: "input",
        targetNodeID: "custom",
        sourcePortID: "out",
      },
    ],
  };
  const loaded = instantiateWorkflow(template, "new");
  assert.equal(loaded.schemaVersion, 2);
  assert.equal(loaded.nodes[1].definitionVersion, 3);
  assert.deepEqual(loaded.nodes[1].data.config, {
    style: { color: "blue" },
    template: "{{new-input.text}}",
  });
  assert.deepEqual(loaded.nodes[1].data.inputsValues.image, {
    type: "ref",
    content: ["new-input", "files", "0"],
  });
  assert.equal(
    loaded.nodes[1].data.inputsValues.prompt.content,
    "改为{{new-input.text}}"
  );
  assert.deepEqual(loaded.nodes[1].data.inputsValues.count, {
    type: "constant",
    content: 7,
  });
  assert.equal(loaded.nodes[1].data.inputsValues.extra, undefined);
  assert.equal(loaded.nodes[1].data.assetId, undefined);
  assert.equal(loaded.nodes[1].data.outputs, undefined);
  assert.deepEqual(loaded.nodes[0].data.config.assetIds, []);
  assert.equal(loaded.nodes[1].data.needsRebind, true);
  assert.deepEqual(loaded.edges[0], {
    id: "new-e",
    sourceNodeID: "new-input",
    targetNodeID: "new-custom",
    sourcePortID: "out",
  });
});
