import { localizedRecord } from './i18n.ts';
import type {
  InputValue,
  NodeDefinition,
  Workflow,
  WorkflowNode,
} from "./generated/contracts";
import {inputSelectors} from "./generated/canvas-layout.ts";
export {inputSelectors};

export interface Schema {
  type?: string;
  title?: string;
  description?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  required?: string[];
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  extra?: { binding?: "config" | "inputsValues"; formComponent?: string };
  [key: string]: unknown;
}
export function normalizeSchema(schema: Record<string, unknown>): Schema {
  return typeof schema.type === "string"
    ? (schema as Schema)
    : { type: "object", properties: schema as Record<string, Schema> };
}
export function createCatalogNode(
  definition: NodeDefinition,
  id: string
): WorkflowNode {
  return {
    id,
    type: definition.type,
    definitionVersion: definition.version,
    position: {x: 80, y: 80},
    data: { label: definition.label, ...structuredClone(definition.defaults) },
  };
}
export interface VariableOption {
  path: string[];
  label: string;
  type: string;
}

export function upstreamOutputs(
  graph: Workflow,
  nodeId: string,
  definitions: NodeDefinition[]
): VariableOption[] {
  const ancestors = new Set<string>();
  const pending = [nodeId];
  while (pending.length) {
    const next = pending.pop();
    for (const edge of graph.edges) {
      if (
        edge.targetNodeID === next &&
        edge.sourceNodeID !== nodeId &&
        !ancestors.has(edge.sourceNodeID)
      ) {
        ancestors.add(edge.sourceNodeID);
        pending.push(edge.sourceNodeID);
      }
    }
  }
  const results: VariableOption[] = [];
  const walk = (schema: Schema, path: string[], label: string, depth = 0) => {
    if (depth > 6) return;
    results.push({ path, label, type: schema.type ?? "unknown" });
    for (const [key, child] of Object.entries(schema.properties ?? {}))
      walk(child, [...path, key], `${label}.${key}`, depth + 1);
    if (schema.type === "array")
      walk(
        schema.items ?? { type: "object" },
        [...path, "0"],
        `${label}[0]`,
        depth + 1
      );
  };
  for (const node of graph.nodes) {
    if (!ancestors.has(node.id)) continue;
    const definition = definitions.find(
      (d) => d.type === node.type && d.version === (node.definitionVersion ?? 1)
    );
    if (!definition) continue;
    for (const [key, field] of Object.entries(
      normalizeSchema(definition.outputSchema).properties ?? {}
    ))
      walk(field, [node.id, key], `${node.data.label} · ${key}`);
  }
  return results;
}
export const categoryLabels: Record<string, string> = localizedRecord({
  input: "输入",
  text: "文本",
  logic: "逻辑",
  output: "输出",
  document: "文档",
  model: "模型",
  image: "图像",
  tool: "工具",
});
export const fieldLabels: Record<string, string> = localizedRecord({
  text: "文本",
  files: "文件",
  data: "数据",
  template: "模板",
  value: "值",
  prompt: "提示词",
  modelId: "模型",
  count: "数量",
  size: "尺寸",
  image: "图片",
  images: "图片列表",
  title: "标题",
  caption: "说明",
  width: "宽度",
  height: "高度",
  columns: "列数",
  cellWidth: "单元宽度",
  cellHeight: "单元高度",
  items: "数组",
  index: "索引",
  assetIds: "素材",
  references: "参考素材",
  preserveReference: "保留参考外观",
});
export function outputAssetIds(output: unknown,options:{preserveDuplicates?:boolean}={}): string[] {
  const ids:string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value && typeof value === "object") {
      const object = value as Record<string, unknown>;
      if (typeof object.assetId === "string") ids.push(object.assetId);
      Object.values(object).forEach(visit);
    }
  };
  visit(output);
  return options.preserveDuplicates?ids:[...new Set(ids)];
}
export function outputSummary(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    for (const key of ["text", "value", "data"])
      if (record[key] !== undefined)
        return typeof record[key] === "string"
          ? record[key]
          : JSON.stringify(record[key]);
  }
  return "";
}
export function referencingNodes(
  graph: Workflow,
  nodeId: string
): WorkflowNode[] {
  const references = (value: unknown): boolean => {
    if (typeof value === "string")
      return [...value.matchAll(/\{\{\s*([^{}\s.]+)\./g)].some(
        (match) => match[1] === nodeId
      );
    if (Array.isArray(value)) return value.some(references);
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (
        record.type === "ref" &&
        Array.isArray(record.content) &&
        record.content[0] === nodeId
      )
        return true;
      if (record.type === "collection" && Array.isArray(record.content))
        return inputSelectors(record as InputValue).some(([source]) => source === nodeId);
      return Object.values(record).some(references);
    }
    return false;
  };
  return graph.nodes.filter(
    (node) => node.id !== nodeId && references(node.data)
  );
}
