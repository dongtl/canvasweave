import {t as tr,getLocale} from './i18n.ts';
import type { GraphOperation, NodeDefinition, Workflow, WorkflowNode } from "./generated/contracts";
import { createCatalogNode, normalizeSchema } from "./node-model.ts";
import { placeNode, type CanvasGeometry } from "./canvas-layout.ts";
export interface PromptResourceSummary {
    key: string;
    name: string;
    category: string;
    tags: string[];
    sourceOrder: number;
    contentHash: string;
    group?: string;
    source?: string;
    sourceObject?: number;
    sourceEntry?: number;
}
export interface PromptResource extends PromptResourceSummary {
    content: string;
}
export interface PromptResourceList {
    items: PromptResourceSummary[];
    total: number;
    categories: {
        name: string;
        count: number;
    }[];
}
export function promptConversationReference(item: PromptResourceSummary): string {
    return tr("\u9009\u7528\u63D0\u793A\u8BCD\u300C{value0}\u300D\uFF08key: {value1}\uFF09\u3002\n\u529F\u80FD\uFF1A{value2}\u3002\n\u8BF7\u6309 key \u8BFB\u53D6\u8BE5\u6761\u6B63\u6587\uFF0C\u518D\u7ED3\u5408\u5F53\u524D\u4EFB\u52A1\u9700\u6C42\u4F7F\u7528\u3002", { value0: item.name, value1: item.key, value2: [item.category, ...item.tags].join("、") });
}
export function promptTargets(graph: Workflow, definitions: NodeDefinition[]): WorkflowNode[] {
    return graph.nodes.filter(node => {
        const definition = definitions.find(item => item.type === node.type && item.version === (node.definitionVersion ?? 1));
        const field = definition && normalizeSchema(definition.inputSchema).properties?.prompt;
        return field?.type === "string" && field.extra?.binding !== "config";
    });
}
/** Create an editable task-local copy; binding adds its dependency atomically. */
export function promptNodeOperations(resource: PromptResourceSummary, content: string, graph: Workflow, definitions: NodeDefinition[], id: string, targetId = "", geometry?: CanvasGeometry): GraphOperation[] {
    if (graph.schemaVersion !== 2)
        throw new Error(tr("\u8BF7\u5148\u65B0\u5EFA\u901A\u7528\u5DE5\u4F5C\u6D41\u4EFB\u52A1\uFF0C\u518D\u52A0\u5165\u63D0\u793A\u8BCD\u8282\u70B9\u3002"));
    if (!content.trim())
        throw new Error(tr("\u63D0\u793A\u8BCD\u6B63\u6587\u4E0D\u80FD\u4E3A\u7A7A\u3002"));
    const definition = definitions.find(item => item.type === "text.template");
    const field = definition && normalizeSchema(definition.inputSchema).properties?.template;
    if (!definition || field?.type !== "string" || field.extra?.binding !== "config")
        throw new Error(tr("\u5F53\u524D\u8282\u70B9\u76EE\u5F55\u672A\u63D0\u4F9B\u53EF\u7528\u7684\u6587\u672C\u6A21\u677F\uFF0C\u8BF7\u5237\u65B0\u8282\u70B9\u76EE\u5F55\u540E\u91CD\u8BD5\u3002"));
    if (targetId && !promptTargets(graph, definitions).some(node => node.id === targetId))
        throw new Error(tr("\u76EE\u6807\u8282\u70B9\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u63D0\u793A\u8BCD\u8F93\u5165\u8282\u70B9\u3002"));
    const node = createCatalogNode(definition, id);
    node.data.label = tr("\u63D0\u793A\u8BCD \u00B7 {value0}", { value0: resource.name });
    node.data.config = { ...node.data.config, template: content };
    node.data.promptResource = { key: resource.key, name: resource.name, contentHash: resource.contentHash };
    const operations: GraphOperation[] = [{ type: "add_node", node: placeNode(graph, node, geometry) }];
    if (targetId)
        operations.push({ type: "bind_input", id: targetId, inputName: "prompt", value: { type: "ref", content: [id, "text"] } });
    return operations;
}
