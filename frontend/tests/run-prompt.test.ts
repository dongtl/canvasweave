import { test } from "node:test";
import assert from "node:assert/strict";
import { imageRunPrompt, promptSources } from "../src/run-prompt.ts";
import { friendlyRunError } from "../src/run-notice.ts";

test("文本审核错误只说明输入文本审核并保留安全追踪标识", () => {
  const detail = friendlyRunError("请求未通过内容审核，请按平台规则检查提示词和参考图。 错误码：InputTextSensitiveContentDetected。 请求ID：safe-log-123。");
  assert.match(detail, /输入文本未通过内容审核/);
  assert.match(detail, /未提供具体命中的词句/);
  assert.match(detail, /InputTextSensitiveContentDetected/);
  assert.match(detail, /safe-log-123/);
  assert.doesNotMatch(detail, /参考图|图片尺寸/);
});

test("文本审核错误保留完整安全子码，不把相似未知代码误分类", () => {
  const detail = friendlyRunError("错误码：InputTextSensitiveContentDetected.Detail。 请求ID：trace-456。");
  assert.match(detail, /错误码：InputTextSensitiveContentDetected\.Detail。/);
  assert.match(detail, /trace-456/);
  assert.match(detail, /输入文本未通过内容审核/);
  assert.doesNotMatch(friendlyRunError("错误码：InputTextSensitiveContentDetectedOther。"), /输入文本未通过内容审核/);
  assert.doesNotMatch(friendlyRunError(`错误码：InputTextSensitiveContentDetected.${"a".repeat(80)}。`), /输入文本未通过内容审核/);
});

test("执行提示词只读取该图片NodeRun的已解析输入，不替换或解释文本", () => {
  const prompt = '<script>alert("fixture")</script>\n' + '历史输入'.repeat(1100);
  assert.equal(imageRunPrompt({ nodeType: "image.generate", inputs: { prompt } }), prompt);
  assert.equal(imageRunPrompt({ nodeType: "image.edit", inputs: { prompt: "原图编辑说明" } }), "原图编辑说明");
  assert.equal(imageRunPrompt({ nodeType: "image.generate", inputs: {} }), undefined);
  assert.equal(imageRunPrompt({ nodeType: "image.generate", inputs: { prompt: { text: "不能伪造" } } }), undefined);
  assert.equal(imageRunPrompt({ nodeType: "llm", inputs: { prompt: "其他节点" } }), undefined);
});

test("当前绑定来源支持引用与模板去重，已删除来源不可假冒存在", () => {
  const graph = { nodes: [{ id: "doc", data: { label: "文档提取" } }], edges: [] };
  const node = { data: { inputsValues: { prompt: { type: "ref", content: ["doc", "text"] } } } };
  assert.deepEqual(promptSources(node, graph), [{ nodeId: "doc", label: "文档提取", path: "text", exists: true }]);
  node.data.inputsValues.prompt = { type: "template", content: "{{doc.text}}\n{{doc.text}} {{deleted.text}}" };
  assert.deepEqual(promptSources(node, graph), [
    { nodeId: "doc", label: "文档提取", path: "text", exists: true },
    { nodeId: "deleted", label: "deleted", path: "text", exists: false },
  ]);
  node.data.inputsValues.prompt = { type: "constant", content: "固定提示词" };
  assert.deepEqual(promptSources(node, graph), []);
});
