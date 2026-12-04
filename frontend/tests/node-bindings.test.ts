import { test } from "node:test";
import assert from "node:assert/strict";
import * as bindings from "../src/node-bindings.ts";

const definition = { type: "text", version: 1, label: "文本", category: "text", description: "", inputSchema: {}, outputSchema: { text: { type: "string" } }, defaults: {} };
const nodes = ["up", "target", "free", "down", "branch"].map(id => ({ id, type: id === "branch" ? "condition" : "text", position: { x: 0, y: 0 }, data: { label: id, inputsValues: {} } }));
const graph = { schemaVersion: 2, nodes, edges: [{ sourceNodeID: "up", targetNodeID: "target" }, { sourceNodeID: "target", targetNodeID: "down" }] };
const definitions = [definition, { ...definition, type: "condition", ports: [{ id: "true", label: "是" }, { id: "false", label: "否" }] }];

test("引用候选包含未连接节点但排除自身与下游以免形成环", () => {
  assert.equal(typeof bindings.bindingOutputs, "function");
  assert.deepEqual(bindings.bindingOutputs(graph, "target", definitions).map(v => v.path[0]), ["up", "free", "branch"]);
});

test("参数保存使用bind_input并携带条件端口，保留别人改的其他输入", () => {
  assert.equal(typeof bindings.nodeEditOperations, "function");
  const original = { ...nodes[1], data: { label: "target", inputsValues: { other: { type: "constant", content: "old" } } } };
  const latest = { ...original, data: { ...original.data, inputsValues: { other: { type: "constant", content: "remote" } } } };
  const changes = { inputsValues: { ...original.data.inputsValues, value: { type: "ref", content: ["branch", "text"] } } };
  assert.deepEqual(bindings.nodeEditOperations(original, latest, changes, { value: "true" }), [{ type: "bind_input", id: "target", inputName: "value", value: { type: "ref", content: ["branch", "text"] }, sourcePortID: "true" }]);
});

test("同一输入冲突保留草稿而不覆盖，清空及模板保持最新其他输入", () => {
  assert.equal(typeof bindings.nodeEditOperations, "function");
  const original = { ...nodes[1], data: { label: "target", inputsValues: { value: { type: "constant", content: 1 }, other: { type: "constant", content: "old" } } } };
  const latest = { ...original, data: { ...original.data, inputsValues: { value: { type: "constant", content: 2 }, other: { type: "constant", content: "new" } } } };
  assert.throws(() => bindings.nodeEditOperations(original, latest, { inputsValues: { ...original.data.inputsValues, value: { type: "constant", content: 3 } } }), /冲突/);
  const latestOther = { ...latest, data: { ...latest.data, inputsValues: { ...latest.data.inputsValues, value: original.data.inputsValues.value } } };
  assert.deepEqual(bindings.nodeEditOperations(original, latestOther, { inputsValues: { other: original.data.inputsValues.other } }), [{ type: "update_node", id: "target", data: { inputsValues: { other: { type: "constant", content: "new" } } } }]);
});

test("新条件依赖必须选端口，已有条件祖先允许沿用依赖", () => {
  assert.equal(typeof bindings.bindingBranch, "function");
  assert.deepEqual(bindings.bindingBranch(graph, "target", "branch", definitions), { ports: [{ id: "true", label: "是" }, { id: "false", label: "否" }], required: true });
  const connected = { ...graph, edges: [...graph.edges, { sourceNodeID: "branch", sourcePortID: "true", targetNodeID: "up" }] };
  assert.equal(bindings.bindingBranch(connected, "target", "branch", definitions).required, false);
});

test("画布内编辑输入也转为共享绑定操作，仍保留位置及字段删除", () => {
  assert.equal(typeof bindings.sharedInputOperations, "function");
  const operations = bindings.sharedInputOperations(graph, [{ type: "update_node", id: "target", position: { x: 9, y: 10 }, unsetData: ["needsRebind"], data: { label: "新标题", inputsValues: { value: { type: "ref", content: ["up", "text"] } } } }]);
  assert.deepEqual(operations, [
    { type: "update_node", id: "target", data: { label: "新标题" } },
    { type: "bind_input", id: "target", inputName: "value", value: { type: "ref", content: ["up", "text"] } },
    { type: "update_node", id: "target", position: { x: 9, y: 10 }, unsetData: ["needsRebind"] },
  ]);
});

test("模板输入通过共享校验保存，修改一个config字段保留远端其他字段", () => {
  const original = { ...nodes[1], data: { label: "target", config: { modelId: "m1", temperature: 1 }, inputsValues: {} } };
  const latest = { ...original, data: { ...original.data, config: { modelId: "m2", temperature: 1 } } };
  assert.deepEqual(bindings.nodeEditOperations(original, latest, { config: { modelId: "m1", temperature: 0.5 }, inputsValues: { prompt: { type: "template", content: "{{up.text}}" } } }), [
    { type: "update_node", id: "target", data: { config: { modelId: "m2", temperature: 0.5 } } },
    { type: "bind_input", id: "target", inputName: "prompt", value: { type: "template", content: "{{up.text}}" } },
  ]);
});

test("组合来源编辑保留固定素材版本、节点路径和成员顺序", () => {
  const fixed = { type: "constant", content: [{ assetId: "upload", version: 2 }] };
  const first = bindings.beginCollection(fixed);
  const withOutput = bindings.editCollectionMember(first, 1, { type: "ref", content: ["up", "images", "0"] });
  const withTwoOutputs = bindings.editCollectionMember(withOutput, 2, { type: "ref", content: ["free", "images"] });
  assert.deepEqual(bindings.nodeEditOperations(nodes[1], nodes[1], { inputsValues: { references: withTwoOutputs } }), [{
    type: "bind_input", id: "target", inputName: "references", value: { type: "collection", content: [
      fixed,
      { type: "ref", content: ["up", "images", "0"] },
      { type: "ref", content: ["free", "images"] },
    ] },
  }]);
  assert.deepEqual(bindings.editCollectionMember(withTwoOutputs, 1).content, [fixed, { type: "ref", content: ["free", "images"] }]);
});

test("组合来源为不同条件节点提交各自的分支边", () => {
  const value = { type: "collection", content: [
    { type: "ref", content: ["branch", "value"] },
    { type: "ref", content: ["second", "value"] },
  ] };
  const withSecond = { ...graph, nodes: [...graph.nodes, { ...nodes[4], id: "second" }] };
  assert.deepEqual(bindings.nodeEditOperations(nodes[1], nodes[1], { inputsValues: { references: value } },
    { references: { branch: "true", second: "false" } }, withSecond), [
    { type: "set_edges", edges: [...graph.edges,
      { sourceNodeID: "branch", targetNodeID: "target", sourcePortID: "true" },
      { sourceNodeID: "second", targetNodeID: "target", sourcePortID: "false" },
    ] },
    { type: "bind_input", id: "target", inputName: "references", value },
  ]);
});
