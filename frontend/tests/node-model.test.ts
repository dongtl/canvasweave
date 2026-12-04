import { test } from "node:test";
import assert from "node:assert/strict";
import {
  upstreamOutputs,
  createCatalogNode,
  normalizeSchema,
  outputAssetIds,
  outputSummary,
  referencingNodes,
} from "../src/node-model.ts";

const definitions = [
  {
    type: "input",
    version: 1,
    label: "输入",
    category: "input",
    description: "输入",
    inputSchema: { text: { type: "string" } },
    outputSchema: {
      files: {
        type: "array",
        items: { type: "object", properties: { assetId: { type: "string" } } },
      },
      text: { type: "string" },
    },
    defaults: { config: { text: "hello" }, inputsValues: {} },
  },
];
test("目录创建节点保留独立默认配置和版本", () => {
  const node = createCatalogNode(definitions[0], "new");
  assert.equal(node.type, "input");
  assert.equal(node.definitionVersion, 1);
  node.data.config.text = "changed";
  assert.equal(definitions[0].defaults.config.text, "hello");
});
test("运行输出递归提取精确素材引用并保留文本摘要", () => {
  assert.deepEqual(
    outputAssetIds({
      images: [
        { assetId: "a" },
        { nested: [{ assetId: "b" }, { assetId: "a" }] },
      ],
      text: "not-an-asset",
    }),
    ["a", "b"]
  );
  assert.equal(outputSummary({ text: "实际模型输出" }), "实际模型输出");
});
test("删除被变量或模板引用的节点前能够指出消费者", () => {
  const nodes = [
    { id: "a", type: "input", position: { x: 0, y: 0 }, data: { label: "a" } },
    {
      id: "b",
      type: "llm",
      position: { x: 0, y: 0 },
      data: {
        label: "b",
        inputsValues: { prompt: { type: "ref", content: ["a", "text"] } },
      },
    },
    {
      id: "c",
      type: "text.template",
      position: { x: 0, y: 0 },
      data: { label: "c", config: { template: "{{a.text}}" } },
    },
  ];
  assert.deepEqual(
    referencingNodes({ nodes, edges: [] }, "a").map((n) => n.id),
    ["b", "c"]
  );
});
test("变量选项只包含控制上游且支持嵌套字段和数组项路径", () => {
  const nodes = ["up", "target", "unrelated", "down"].map((id) => ({
    ...createCatalogNode(definitions[0], id),
    data: { label: id },
  }));
  const graph = {
    schemaVersion: 2,
    nodes,
    edges: [
      { sourceNodeID: "up", targetNodeID: "target" },
      { sourceNodeID: "target", targetNodeID: "down" },
    ],
  };
  const options = upstreamOutputs(graph, "target", definitions);
  assert.ok(
    options.some((item) => item.path.join(".") === "up.files.0.assetId")
  );
  assert.ok(options.some((item) => item.path.join(".") === "up.text"));
  assert.ok(options.every((item) => item.path[0] === "up"));
});
test("字段record与标准JSON schema统一成object schema", () => {
  assert.deepEqual(normalizeSchema({ text: { type: "string" } }), {
    type: "object",
    properties: { text: { type: "string" } },
  });
  assert.deepEqual(
    normalizeSchema({ type: "object", properties: {}, required: ["text"] }),
    { type: "object", properties: {}, required: ["text"] }
  );
});
