import { t as tr, getLocale } from './i18n.ts';
import type { InputValue, NodeDefinition, Workflow, WorkflowNode } from "./generated/contracts";
import { fieldLabels, normalizeSchema, type Schema } from "./node-model.ts";

export interface ImageConstraints {
  supportedSizes: string[];
  minPixels: number;
  maxPixels: number;
  minAspectRatio: number;
  maxAspectRatio: number;
  minCount: number;
  maxCount?: number;
  allowCustomSize: boolean;
  verified?: boolean;
}

export function imageConstraints(definition: NodeDefinition): ImageConstraints | undefined {
  const value = definition.capabilities?.imageConstraints as ImageConstraints | undefined;
  if (!value || !Array.isArray(value.supportedSizes) || !value.supportedSizes.every(size => typeof size === "string") || typeof value.allowCustomSize !== "boolean") return;
  if(value.allowCustomSize&&value.verified===false)return;
  // Preset-only administrator declarations are limits, even without verified Ark ranges.
  if(value.allowCustomSize&&![value.minPixels,value.maxPixels,value.minAspectRatio,value.maxAspectRatio].every(Number.isFinite))return;
  if (value.maxCount !== undefined && !Number.isFinite(value.maxCount)) return;
  return {...value,minCount:Number.isFinite(value.minCount)?value.minCount:1};
}

export function imageSizeError(value: unknown, constraints: ImageConstraints): string | undefined {
  if (typeof value === "string" && constraints.supportedSizes.includes(value)) return;
  if (!constraints.allowCustomSize) return tr("请选择当前模型支持的尺寸预设。");
  if (typeof value !== "string" || !/^[1-9]\d*x[1-9]\d*$/.test(value)) return tr("请选择尺寸预设，或输入宽x高（像素）。");
  const [width, height] = value.split("x").map(Number);
  const pixels = width * height, ratio = width / height;
  if (!Number.isSafeInteger(pixels) || pixels < constraints.minPixels || pixels > constraints.maxPixels)
    return tr("像素总数须在 {min}–{max} 之间。",{min:constraints.minPixels.toLocaleString(getLocale()),max:constraints.maxPixels.toLocaleString(getLocale())});
  if (ratio < constraints.minAspectRatio || ratio > constraints.maxAspectRatio)
    return tr("宽高比须在 {min}–{max} 之间。",{min:constraints.minAspectRatio,max:constraints.maxAspectRatio});
}

function valueError(value: unknown, schema: Schema): string | undefined {
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) return tr("请选择支持的选项。");
  if (schema.type === "integer" && !Number.isInteger(value)) return tr("请输入整数。");
  if ((schema.type === "number" || schema.type === "integer") && (typeof value !== "number" || !Number.isFinite(value))) return tr("请输入有效数字。");
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return tr("不能小于 {min}。",{min:schema.minimum});
    if (typeof schema.maximum === "number" && value > schema.maximum) return tr("不能大于 {max}。",{max:schema.maximum});
  }
  if (schema.type === "string" && typeof value !== "string") return tr("请输入文本。");
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return tr("至少填写 {value} 个字符。",{value:schema.minLength});
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return tr("最多填写 {value} 个字符。",{value:schema.maxLength});
    if (typeof schema.pattern === "string") {
      try { if (!new RegExp(schema.pattern).test(value)) return schema.description ?? tr("格式不符合节点要求。"); } catch { /* API remains authoritative for unfamiliar schema features. */ }
    }
  }
  if (schema.type === "array" && !Array.isArray(value)) return tr("请选择列表内容。");
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return tr("至少选择 {value} 项。",{value:schema.minItems});
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return tr("最多选择 {value} 项。",{value:schema.maxItems});
  }
  if (schema.type === "boolean" && typeof value !== "boolean") return tr("请选择是或否。");
}

const reservedKeys = new Set(["__proto__", "prototype", "constructor"]);
function validSelector(selector: unknown): boolean {
  return Array.isArray(selector) && selector.length >= 2 && selector.every((part, index) =>
    typeof part === "string" && part.trim() && part.length <= 128 && !reservedKeys.has(part) &&
    (index !== 1 || !/[.\s]/.test(part)));
}

function collectionItemError(item: unknown, schema: Schema): string | undefined {
  const error = valueError(item, schema);
  if (error) return error;
  if (Array.isArray(item) && schema.items) {
    for (const member of item) {
      const error = collectionItemError(member, schema.items);
      if (error) return error;
    }
  }
  if (schema.type === "object") {
    if (!item || typeof item !== "object" || Array.isArray(item)) return tr("请选择有效的对象来源。");
    const data = item as Record<string, unknown>;
    if (schema.required?.some(key => !Object.hasOwn(data, key))) return tr("请填写完整的固定来源。");
    for (const [key, field] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(data, key)) continue;
      const error = collectionItemError(data[key], field);
      if (error) return error;
    }
  }
}

function collectionError(content: unknown, schema: Schema): string | undefined {
  if (schema.type !== "array") return tr("组合来源只用于数组输入。");
  if (!Array.isArray(content)) return tr("组合来源必须是列表。");
  let containsReference = false;
  const fixed: unknown[] = [];
  for (const [index, member] of content.entries()) {
    if (member?.type === "ref") {
      if (!validSelector(member.content)) return tr("第 {index} 项请选择完整的节点输出，数组下标应为独立路径段。",{index:index + 1});
      containsReference = true;
    } else if (member?.type === "constant" && member.content !== undefined) {
      if (Array.isArray(member.content)) fixed.push(...member.content);
      else fixed.push(member.content);
    } else if (member?.type === "constant") return tr("请填写第 {index} 项固定值。",{index:index + 1});
    else return tr("第 {index} 项必须为固定值或节点输出。",{index:index + 1});
  }
  const knownSchema = containsReference ? { ...schema, minItems: undefined, enum: undefined } : schema;
  return collectionItemError(fixed, knownSchema);
}

function hasCollectionItems(value: InputValue | undefined): boolean {
  return value?.type === "collection" && Array.isArray(value.content) && value.content.some(member =>
    member?.type === "ref" || member?.type === "constant" && (!Array.isArray(member.content) || member.content.length > 0));
}

export function nodeValidationErrors(node: WorkflowNode, definition: NodeDefinition, mode: "save" | "run") {
  const schema = normalizeSchema(definition.inputSchema), constraints = imageConstraints(definition);
  const errors: Array<{ field: string; group: "config" | "inputsValues"; message: string }> = [];
  for (const [field, fieldSchema] of Object.entries(schema.properties ?? {})) {
    const group = fieldSchema.extra?.binding ?? (field in (definition.defaults.config ?? {}) ? "config" : "inputsValues");
    const bound = node.data.inputsValues?.[field] ?? definition.defaults.inputsValues?.[field];
    const configured = node.data.config?.[field];
    const value = group === "config" ? configured === undefined ? definition.defaults.config?.[field] : configured : bound?.content;
    const label = fieldSchema.title ?? fieldLabels[field] ?? field;
    let message: string | undefined;
    if (group === "inputsValues" && bound?.type === "collection") {
      message = collectionError(bound.content, fieldSchema);
    } else if (group === "inputsValues" && bound?.type === "template" && (fieldSchema.type === "array" || typeof bound.content !== "string")) {
      message = fieldSchema.type === "array" ? tr("数组输入请使用组合来源、节点输出或固定值。") : tr("引用模板必须为文本。");
    } else if (value === undefined || value === "") {
      if (mode === "run" && schema.required?.includes(field)) message = tr("请先填写。");
      if (group === "config" && field === "size" && constraints) message = imageSizeError(value, constraints);
    } else if (group === "inputsValues" && bound?.type === "ref") {
      if (!validSelector(bound.content)) message = tr("请选择完整的节点输出，数组下标应为独立路径段。");
    } else if (group === "inputsValues" && bound?.type === "template") {
      if (mode === "run" && schema.required?.includes(field) && !bound.content.trim()) message = tr("请先填写引用模板。");
    } else if (group === "config" && typeof value === "string" && value.includes("{{")) {
      // Resolved template values must be checked by the execution service.
    } else {
      message = group === "config" && field === "size" && constraints ? imageSizeError(value, constraints) : valueError(value, fieldSchema);
      if (group === "config" && field === "count" && constraints && (typeof value !== "number" || !Number.isInteger(value) || value < constraints.minCount || (constraints.maxCount !== undefined && value > constraints.maxCount))) message = constraints.maxCount === undefined ? tr("请填写不小于 {count} 的整数。",{count:constraints.minCount}) : tr("请填写 {count}–{count2} 之间的整数。",{count:constraints.minCount,count2:constraints.maxCount});
      if (mode === "run" && schema.required?.includes(field) && typeof value === "string" && !value.trim()) message = tr("请先填写。");
    }
    if (message) errors.push({ field, group, message: tr("{name}：{message}",{name:label,message}) });
  }
  if (mode === "run" && node.type === "image.generate" &&
      (node.data.config?.preserveReference ?? definition.defaults.config?.preserveReference) === true) {
    const refs = node.data.inputsValues?.references;
    if (!refs || (refs.type === "constant" && (!Array.isArray(refs.content) || !refs.content.length)) ||
        (refs.type === "collection" && !hasCollectionItems(refs)))
      errors.push({field: "references", group: "inputsValues", message: tr("已要求参考原图，请先绑定实际图片；不能以空参考继续生图。")});
  }
  return errors;
}

export function promptAdvice(node: WorkflowNode, graph: Workflow, definition?: NodeDefinition): string | undefined {
  if (!node.type.startsWith("image.")) return;
  const warnings: string[] = [];
  const prompt = node.data.inputsValues?.prompt;
  if (prompt?.type === "ref" && prompt.content[1] === "text" && graph.nodes.some(source => source.id === prompt.content[0] && source.type === "document.extract"))
    warnings.push(tr("当前提示词直接引用文档全文。建议先用文本模型整理成清晰的画面描述；仍可按当前配置运行。"));
  const preserve = node.data.config?.preserveReference ?? definition?.defaults.config?.preserveReference;
  const references = node.data.inputsValues?.references;
  const original = node.data.inputsValues?.image;
  const hasReferences = references?.type === "ref" || hasCollectionItems(references) ||
    (references?.type === "constant" && Array.isArray(references.content) && references.content.length > 0);
  const hasOriginal = node.type === "image.edit" && original && (original.type !== "constant" || Boolean(original.content));
  if (preserve === true && !hasReferences && !hasOriginal) warnings.push(tr("当前要求参考原图，但没有绑定图片，执行将被阻止。请实际看图并选择匹配素材；仅纯创意图才明确关闭参考要求。"));
  return warnings.length ? warnings.join("\n") : undefined;
}
