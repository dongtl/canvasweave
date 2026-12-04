import { test } from "node:test";
import assert from "node:assert/strict";
import { imageConstraints, imageSizeError, nodeValidationErrors, promptAdvice } from "../src/node-validation.ts";

const constraints = { supportedSizes: ["MEDIUM"], minPixels: 100, maxPixels: 10000, minAspectRatio: 0.5, maxAspectRatio: 2, minCount: 1, maxCount: 3, allowCustomSize: true };
const definition = { type: "image.generate", defaults: { config: { count: 1, size: "MEDIUM" } }, capabilities: { imageConstraints: constraints }, inputSchema: { type: "object", required: ["prompt"], properties: {
  prompt: { type: "string", minLength: 1, extra: { binding: "inputsValues" } },
  count: { type: "integer", minimum: 1, maximum: 3, extra: { binding: "config" } },
  size: { type: "string", extra: { binding: "config" } },
  references: { type: "array", maxItems: 2, extra: { binding: "inputsValues" } },
} } };
const node = { id: "image", type: "image.generate", data: { label: "海报", config: {}, inputsValues: { prompt: { type: "constant", content: "画一张海报" } } } };

test("尺寸校验仅采用目录能力，支持预设/像素上下界/比例", () => {
  assert.equal(imageSizeError("MEDIUM", constraints), undefined);
  assert.equal(imageSizeError("10x10", constraints), undefined);
  assert.match(imageSizeError("2K", constraints), /尺寸/);
  assert.match(imageSizeError("2x2", constraints), /像素/);
  assert.match(imageSizeError("101x100", constraints), /像素/);
  assert.match(imageSizeError("100x10", constraints), /宽高比/);
  assert.match(imageSizeError("10x10", { ...constraints, allowCustomSize: false }), /预设/);
});

test("运行校验有效默认值、整数/数量边界和素材数量，保存允许未填必填输入", () => {
  assert.deepEqual(nodeValidationErrors(node, definition, "run"), []);
  const invalid = { ...node, data: { ...node.data, config: { count: 1.5 }, inputsValues: { references: { type: "constant", content: [{}, {}, {}] } } } };
  const errors = nodeValidationErrors(invalid, definition, "run");
  assert(errors.some(error => error.field === "count"));
  assert(errors.some(error => error.field === "references"));
  assert(errors.some(error => error.field === "prompt"));
  assert(!nodeValidationErrors(invalid, definition, "save").some(error => error.field === "prompt"));
});

test("变量实际值由服务端预检，文档全文直连生图仅提醒不禁止", () => {
  const referenced = { ...node, data: { ...node.data, inputsValues: { prompt: { type: "ref", content: ["doc", "text"] } } } };
  assert.deepEqual(nodeValidationErrors(referenced, definition, "run"), []);
  assert.match(promptAdvice(referenced, { nodes: [{ id: "doc", type: "document.extract" }], edges: [] }), /文档全文/);
  assert.equal(promptAdvice(node, { nodes: [], edges: [] }), undefined);
});

test("未验证模型不套用其他模型范围，已验证尺寸清空时明确提示", () => {
  const unverified = { ...definition, capabilities: { imageConstraints: { ...constraints, verified: false } } };
  assert.equal(imageConstraints(unverified), undefined);
  const custom = { ...node, data: { ...node.data, config: { size: "9000x9000" } } };
  assert.deepEqual(nodeValidationErrors(custom, unverified, "run"), []);
  assert(nodeValidationErrors({ ...node, data: { ...node.data, config: { size: "" } } }, definition, "run").some(error => error.field === "size"));
});

test("要求原图却没有绑定时阻止运行，也不把文字误当图片", () => {
  const preserve = { ...node, data: { ...node.data, config: { preserveReference: true } } };
  assert.match(promptAdvice(preserve, { nodes: [], edges: [] }, definition), /没有绑定图片/);
  assert(nodeValidationErrors(preserve, definition, "run").some(error => error.field === "references"));
  assert.deepEqual(nodeValidationErrors(preserve, definition, "save"), []);
  const referenced = { ...preserve, data: { ...preserve.data, inputsValues: { ...preserve.data.inputsValues, references: { type: "constant", content: [{ assetId: "reference" }] } } } };
  assert.equal(promptAdvice(referenced, { nodes: [], edges: [] }, definition), undefined);
});

test("模型未声明批次数量上限时不编造上限，尺寸能力仍生效", () => {
  const actual = structuredClone(definition);
  delete actual.capabilities.imageConstraints.maxCount;
  delete actual.inputSchema.properties.count.maximum;
  assert(imageConstraints(actual));
  const many = {...node, data: {...node.data, config: {count: 20}}};
  assert.deepEqual(nodeValidationErrors(many, actual, "run"), []);
});

test("组合来源验证每个成员，模板不能保存为数组输入", () => {
  const withBinding = (field, binding) => ({ ...node, data: { ...node.data, inputsValues: { ...node.data.inputsValues, [field]: binding } } });
  const ref = { type: "ref", content: ["gen", "images", "0"] };
  const valid = withBinding("references", { type: "collection", content: [{ type: "constant", content: { assetId: "asset" } }, ref] });
  assert.deepEqual(nodeValidationErrors(valid, definition, "run"), []);
  for (const [field, value] of [
    ["prompt", { type: "collection", content: [ref] }],
    ["references", { type: "collection", content: [{ type: "ref", content: ["gen", "images.0"] }] }],
    ["references", { type: "template", content: "{{gen.images}}" }],
    ["references", { type: "collection", content: [{ type: "constant", content: [{}, {}, {}] }, ref] }],
  ]) {
    assert(nodeValidationErrors(withBinding(field, value), definition, "save").some(error => error.field === field));
  }
});
