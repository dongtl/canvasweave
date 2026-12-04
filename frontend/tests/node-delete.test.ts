import { test } from "node:test";
import assert from "node:assert/strict";
import { planNodeDeletion } from "../src/node-delete.ts";

const node = (id, data = {}) => ({ id, type: "llm", position: { x: 0, y: 0 }, data: { label: id, ...data } });
const source = node("source");
const ref = node("consumer", { inputsValues: { prompt: { type: "ref", content: ["source", "text"] } } });
const template = node("template", { config: { template: "内容：{{source.text}}" } });

test("删除计划列出变量和模板字段，精确清除后与删除同批提交", () => {
  const downstream = node("downstream", {
    inputsValues: { prompt: ref.data.inputsValues.prompt, keep: { type: "constant", content: "{{source.text}}" } },
    config: { template: "内容：{{source.text}}", modelId: "default" },
  });
  const plan = planNodeDeletion({ nodes: [source, downstream], edges: [] }, ["source"]);
  assert.deepEqual(plan.affected, [{ id: "downstream", label: "downstream", fields: ["inputsValues.prompt", "config.template"] }]);
  assert.deepEqual(plan.operations, [
    { type: "update_node", id: "downstream", data: { inputsValues: { keep: { type: "constant", content: "{{source.text}}" } }, config: { modelId: "default" } } },
    { type: "remove_node", id: "source" },
  ]);
});

test("多选删除允许批次内部引用，去重且忽略已消失节点", () => {
  const plan = planNodeDeletion({ nodes: [source, ref], edges: [] }, ["source", "consumer", "source", "gone"]);
  assert.deepEqual(plan.affected, []);
  assert.deepEqual(plan.operations, [
    { type: "remove_node", id: "source" }, { type: "remove_node", id: "consumer" },
  ]);
});

test("移除中间节点导致祖先引用失效时，也明确清除该字段", () => {
  const middle = node("middle");
  const plan = planNodeDeletion({ nodes: [source, middle, template], edges: [
    { sourceNodeID: "source", targetNodeID: "middle" }, { sourceNodeID: "middle", targetNodeID: "template" },
  ] }, ["middle"]);
  assert.deepEqual(plan.affected, [{ id: "template", label: "template", fields: ["config.template"] }]);
  assert.equal(plan.operations[0].type, "update_node");
});
