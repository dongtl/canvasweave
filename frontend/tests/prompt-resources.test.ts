import { test } from "node:test";
import assert from "node:assert/strict";
import { promptConversationReference, promptNodeOperations, promptTargets } from "../src/prompt-resources.ts";
import { api } from "../src/api.ts";

const item = { key: "prompt-017", name: "产品场景融合", category: "产品场景融合", tags: ["场景", "产品"], sourceOrder: 17, contentHash: "original-hash", content: "原文不应进入对话索引" };
const definition = { type: "text.template", version: 3, label: "文本模板", category: "text", description: "文本模板", inputSchema: { type: "object", properties: { template: { type: "string", extra: { binding: "config" } } } }, outputSchema: { type: "object", properties: { text: { type: "string" } } }, defaults: { config: { template: "" }, inputsValues: {} } };
const imageDefinition = { type: "image.generate", version: 1, label: "生图", category: "image", description: "生图", inputSchema: { type: "object", properties: { prompt: { type: "string", extra: { binding: "inputsValues" } } } }, outputSchema: {}, defaults: {} };
const graph = { schemaVersion: 2, nodes: [{ id: "image", type: "image.generate", definitionVersion: 1, data: { label: "产品图", inputsValues: { images: { type: "constant", content: [{ assetId: "selected-image" }] } } }, position: { x: 0, y: 0 } }], edges: [] };

test("引用到对话仅包含资源索引，完整正文与改写内容不泄入对话", () => {
  const reference = promptConversationReference(item);
  assert.ok(reference.includes("prompt-017"));
  assert.ok(reference.includes("产品场景融合"));
  assert.ok(reference.includes("场景"));
  assert.ok(!reference.includes(item.content));
  assert.ok(!reference.includes(item.contentHash));
});

test("加入画布保留原文格式和来源身份，使用注册版本且不修改共享源", () => {
  const edited = "  当前任务改写\n\n第二段\n";
  const operations = promptNodeOperations(item, edited, graph, [definition, imageDefinition], "new");
  assert.equal(operations.length, 1);
  const node = operations[0].node;
  assert.equal(node.definitionVersion, 3);
  assert.equal(node.type, "text.template");
  assert.equal(node.data.config.template, edited);
  assert.deepEqual(node.data.promptResource, { key: "prompt-017", name: "产品场景融合", contentHash: "original-hash" });
  assert.equal(item.content, "原文不应进入对话索引");
  assert.equal(definition.defaults.config.template, "");
});

test("可选连线只绑定选择节点的 prompt，不重设连线也不改图片输入", () => {
  const before = structuredClone(graph);
  const operations = promptNodeOperations(item, item.content, graph, [definition, imageDefinition], "prompt-node", "image");
  assert.deepEqual(operations[1], { type: "bind_input", id: "image", inputName: "prompt", value: { type: "ref", content: ["prompt-node", "text"] } });
  assert.equal(operations.length, 2);
  assert.deepEqual(graph, before);
  assert.deepEqual(promptTargets(graph, [definition, imageDefinition]).map(node => node.id), ["image"]);
  assert.throws(() => promptNodeOperations(item, item.content, graph, [definition, imageDefinition], "new", "gone"));
});

test("缺失或不兼容的注册定义不能构造伪节点，旧版任务与空正文拒绝加入", () => {
  assert.throws(() => promptNodeOperations(item, item.content, graph, [], "new"));
  assert.throws(() => promptNodeOperations(item, item.content, graph, [{ ...definition, inputSchema: {} }], "new"));
  assert.throws(() => promptNodeOperations(item, "   ", graph, [definition], "new"));
  assert.throws(() => promptNodeOperations(item, item.content, { ...graph, schemaVersion: 1 }, [definition], "new"));
});

test("列表搜索只请求索引，单条正文按 key 独立读取且保留同名条目", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path) => {
    calls.push(path);
    return Response.json(calls.length === 1 ? { items: [{ ...item, content: undefined }, { ...item, key: "prompt-018", sourceOrder: 18, content: undefined }], total: 2, categories: [] } : item);
  };
  try {
    const listing = await api.prompts("柔光 & 产品", "产品场景融合");
    assert.equal(calls.length, 1);
    assert.deepEqual(listing.items.map(row => row.key), ["prompt-017", "prompt-018"]);
    assert.ok(listing.items.every(row => !("content" in row)));
    await api.promptResource("folder/key #17");
    const url = new URL(String(calls[0]), "http://test");
    assert.equal(url.pathname, "/api/resources/prompts");
    assert.equal(url.searchParams.get("query"), "柔光 & 产品");
    assert.equal(url.searchParams.get("category"), "产品场景融合");
    assert.equal(calls[1], "/api/resources/prompts/folder%2Fkey%20%2317");
  } finally { globalThis.fetch = original; }
});
