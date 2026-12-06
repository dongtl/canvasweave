import {t as tr,getLocale} from './i18n.ts';
import type { Workflow, WorkflowNode, GraphOperation, Asset, AssetRef, ResultRef, } from "./generated/contracts";
/** Read projection only: source relationships must never become execution edges. */
export interface CanvasRelationship {
    id: string;
    kind: 'execution' | 'source';
    sourceNodeID: string;
    targetNodeID: string;
    inputName?: string;
    assetRefs?: AssetRef[];
    readOnly: boolean;
}
export const isSourceLine = (line: {id?: string; kind?: string; readOnly?: boolean; data?: {canvasSourceId?: string}; lineData?: {canvasSourceId?: string}}) =>
    line.kind === 'source' && line.readOnly === true ||
    [line.data?.canvasSourceId, line.lineData?.canvasSourceId].some(id => id?.startsWith('source:'));
const executionEdges = <T extends {id?: string}>(edges: T[]) => edges.filter(edge => !isSourceLine(edge));
type FlowDocument = {
    schemaVersion?: 1 | 2;
    nodes: Array<{
        id: string;
        type: string | number;
        meta?: {
            position?: {
                x: number;
                y: number;
            };
            definitionVersion?: number;
        };
        data?: Record<string, unknown>;
    }>;
    edges: Array<{
        sourceNodeID: string;
        targetNodeID: string;
        sourcePortID?: string | number;
        targetPortID?: string | number;
        id?: string;
        data?: {canvasSourceId?: string};
    }>;
};
export function toFlow(graph: Workflow, relationships: CanvasRelationship[] = []): FlowDocument {
    const ids = new Set(graph.nodes.map(node => node.id));
    const execution = executionEdges(graph.edges);
    const sourceLines = relationships.filter(line => line.kind === 'source' && isSourceLine(line) &&
        ids.has(line.sourceNodeID) && ids.has(line.targetNodeID) && line.sourceNodeID !== line.targetNodeID &&
        !execution.some(edge => edge.sourceNodeID === line.sourceNodeID && edge.targetNodeID === line.targetNodeID))
        .map(({id, sourceNodeID, targetNodeID}) => ({id, sourceNodeID, targetNodeID, data:{canvasSourceId:id}}));
    return {
        ...(graph.schemaVersion ? { schemaVersion: graph.schemaVersion } : {}),
        nodes: graph.nodes.map((n) => ({
            id: n.id,
            type: n.type,
            meta: {
                position: { ...n.position },
                ...(n.definitionVersion !== undefined
                    ? { definitionVersion: n.definitionVersion }
                    : {}),
            },
            data: structuredClone(n.data),
        })),
        edges: structuredClone([...execution, ...sourceLines]),
    };
}
export function fromFlow(flow: FlowDocument, baseline?: Workflow): Workflow {
    const schemaVersion = flow.schemaVersion ?? baseline?.schemaVersion;
    return {
        ...(schemaVersion ? { schemaVersion } : {}),
        nodes: flow.nodes.map((n) => ({
            id: n.id,
            type: n.type as WorkflowNode["type"],
            ...((n.meta?.definitionVersion ??
                baseline?.nodes.find((old) => old.id === n.id)?.definitionVersion) !==
                undefined
                ? {
                    definitionVersion: n.meta?.definitionVersion ??
                        baseline?.nodes.find((old) => old.id === n.id)?.definitionVersion,
                }
                : {}),
            position: n.meta?.position ?? { x: 0, y: 0 },
            data: { label: String(n.type), ...n.data },
        })),
        edges: executionEdges(flow.edges).map((edge) => {
            const stored = baseline?.edges.find(old => old.sourceNodeID === edge.sourceNodeID && old.targetNodeID === edge.targetNodeID &&
                String(old.sourcePortID ?? '') === String(edge.sourcePortID ?? '') && String(old.targetPortID ?? '') === String(edge.targetPortID ?? ''));
            const {data: _displayData, ...execution} = edge;
            return {
            ...stored,
            ...execution,
            ...(edge.sourcePortID !== undefined
                ? { sourcePortID: String(edge.sourcePortID) }
                : {}),
            ...(edge.targetPortID !== undefined
                ? { targetPortID: String(edge.targetPortID) }
                : {}),
        };}) as Workflow["edges"],
    };
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function nodeFieldChanges(baseline: Record<string, unknown>, values: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(values).filter(([key, value]) => !equal(baseline[key], value)));
}
export function mergeNodeEdit(baseline: Record<string, unknown>, current: Record<string, unknown>, changes: Record<string, unknown>) {
    for (const [key, value] of Object.entries(changes)) {
        if (!equal(current[key], baseline[key]) && !equal(current[key], value))
            throw new Error(tr("\u53C2\u6570 {value0} \u5DF2\u88AB\u4FEE\u6539\uFF0C\u5B58\u5728\u51B2\u7A81\uFF1B\u8BF7\u5173\u95ED\u8BBE\u7F6E\u540E\u91CD\u65B0\u68C0\u67E5", { value0: key }));
    }
    return changes;
}
export function continueDraft(sent: Workflow, newer: Workflow, saved: Workflow): Workflow {
    return mergeGraph(sent, newer, saved);
}
export function instantiateWorkflow(template: Workflow, prefix: string): Workflow {
    const ids = new Map(template.nodes.map((n) => [n.id, `${prefix}-${n.id}`]));
    const remapTemplate = (text: string) => text.replace(/\{\{\s*([^{}\s.]+)(\.[^{}]*?)\s*\}\}/g, (match, id, path) => ids.has(id) ? `{{${ids.get(id)}${path}}}` : match);
    const clean = (value: unknown, key = "", literal = false): unknown => {
        if (["assetIds", "sourceIds"].includes(key))
            return [];
        if (["assetId", "baseAssetId", "sourceId", "taskId"].includes(key))
            return undefined;
        if (typeof value === "string")
            return literal ? value : remapTemplate(value);
        if (Array.isArray(value))
            return value
                .map((item) => clean(item, "", literal))
                .filter((item) => item !== undefined);
        if (!value || typeof value !== "object")
            return value;
        const object = value as Record<string, unknown>;
        if ("assetId" in object || "taskId" in object)
            return undefined;
        if (!literal && object.type === "ref" && Array.isArray(object.content)) {
            const [id, ...path] = object.content;
            return ids.has(String(id))
                ? { ...object, content: [ids.get(String(id)), ...path] }
                : undefined;
        }
        if (!literal && object.type === "collection" && Array.isArray(object.content)) {
            const content = object.content.flatMap(item => {
                if (item?.type !== "constant") {
                    const binding = clean(item);
                    return binding === undefined ? [] : [binding];
                }
                const fixed = clean(item.content, "", true);
                return fixed === undefined ? [] : [{ type: "constant", content: fixed }];
            });
            return { type: "collection", content };
        }
        if (!literal && object.type === "constant") {
            const content = clean(object.content);
            return content === undefined ? undefined : { ...object, content };
        }
        return Object.fromEntries(Object.entries(object)
            .map(([k, v]) => [k, clean(v, k, literal)])
            .filter(([, v]) => v !== undefined));
    };
    const runtimeKeys = new Set([
        "assetId",
        "baseAssetId",
        "outputs",
        "runId",
        "nodeRun",
        "status",
        "error",
        "facts",
        "title",
        "caption",
        "postText",
        "evidence",
        "repairRegion",
        "extractionStatus",
    ]);
    return {
        ...(template.schemaVersion
            ? { schemaVersion: template.schemaVersion }
            : {}),
        nodes: template.nodes.map((node) => ({
            ...node,
            id: ids.get(node.id)!,
            data: {
                ...Object.fromEntries(Object.entries(node.data)
                    .filter(([key]) => !runtimeKeys.has(key))
                    .map(([key, value]) => [key, clean(value, key)])
                    .filter(([, value]) => value !== undefined)),
                label: node.data.label,
                ...(node.type === "review" ? { approved: false } : {}),
                sourceIds: [],
                needsRebind: true,
            },
        })),
        edges: template.edges.map((e) => ({
            ...e,
            ...(e.id ? { id: `${prefix}-${e.id}` } : {}),
            sourceNodeID: ids.get(e.sourceNodeID)!,
            targetNodeID: ids.get(e.targetNodeID)!,
        })),
    };
}
export function diffGraph(before: Workflow, after: Workflow): GraphOperation[] {
    if ((before.schemaVersion ?? 1) !== (after.schemaVersion ?? 1))
        throw new Error(tr("\u5DE5\u4F5C\u6D41\u7248\u672C\u4E0D\u80FD\u5728\u539F\u4EFB\u52A1\u4E2D\u4FEE\u6539\uFF0C\u8BF7\u65B0\u5EFA\u4EFB\u52A1"));
    const operations: GraphOperation[] = [];
    const previous = new Map(before.nodes.map((n) => [n.id, n]));
    const remaining = new Set(after.nodes.map((n) => n.id));
    for (const node of before.nodes)
        if (!remaining.has(node.id))
            operations.push({ type: "remove_node", id: node.id });
    for (const node of after.nodes) {
        const old = previous.get(node.id);
        if (!old) {
            operations.push({ type: "add_node", node });
            continue;
        }
        if (old.type !== node.type ||
            (old.definitionVersion ?? 1) !== (node.definitionVersion ?? 1))
            throw new Error(tr("\u8282\u70B9\u7C7B\u578B\u6216\u7248\u672C\u4E0D\u80FD\u76F4\u63A5\u4FEE\u6539\uFF0C\u8BF7\u91CD\u65B0\u6DFB\u52A0\u8282\u70B9"));
        const data: Record<string, unknown> = {};
        const unsetData = Object.keys(old.data).filter((key) => !(key in node.data));
        for (const [key, value] of Object.entries(node.data))
            if (!equal(old.data[key], value))
                data[key] = value;
        const position = equal(old.position, node.position)
            ? undefined
            : node.position;
        if (position || Object.keys(data).length || unsetData.length)
            operations.push({
                type: "update_node",
                id: node.id,
                ...(position ? { position } : {}),
                ...(Object.keys(data).length ? { data } : {}),
                ...(unsetData.length ? { unsetData } : {}),
            });
    }
    const beforeEdges = executionEdges(before.edges), afterEdges = executionEdges(after.edges);
    if (!equal(beforeEdges, afterEdges))
        operations.push({ type: "set_edges", edges: afterEdges });
    return operations;
}
export function resolveResult(ref: ResultRef, assets: Asset[], graph: Workflow) {
    return {
        asset: assets.find((a) => a.id === ref.assetId),
        node: graph.nodes.find((n) => n.id === ref.nodeId),
    };
}
/** Three-way merge only independent changes; a shared field conflict stays visible. */
export function mergeGraph(base: Workflow, local: Workflow, remote: Workflow): Workflow {
    const result = structuredClone(remote);
    const original = new Map(base.nodes.map((n) => [n.id, n]));
    for (const operation of diffGraph(base, local)) {
        if (operation.type === "add_node") {
            const existing = result.nodes.find((n) => n.id === operation.node.id);
            if (existing && !equal(existing, operation.node))
                throw new Error(tr("\u8282\u70B9\u65B0\u589E\u51B2\u7A81\uFF0C\u8BF7\u68C0\u67E5\u6700\u65B0\u753B\u5E03"));
            if (!existing)
                result.nodes.push(operation.node);
        }
        else if (operation.type === "remove_node") {
            const existing = result.nodes.find((n) => n.id === operation.id);
            if (existing && !equal(existing, original.get(operation.id)))
                throw new Error(tr("\u8282\u70B9\u5220\u9664\u51B2\u7A81\uFF0C\u5176\u4ED6\u64CD\u4F5C\u5DF2\u4FEE\u6539\u8BE5\u8282\u70B9"));
            result.nodes = result.nodes.filter((n) => n.id !== operation.id);
            result.edges = result.edges.filter((e) => e.sourceNodeID !== operation.id && e.targetNodeID !== operation.id);
        }
        else if (operation.type === "update_node") {
            const current = result.nodes.find((n) => n.id === operation.id), old = original.get(operation.id);
            if (!current || !old)
                throw new Error(tr("\u8282\u70B9\u66F4\u65B0\u51B2\u7A81\uFF0C\u8BE5\u8282\u70B9\u5DF2\u5220\u9664"));
            if (operation.position) {
                if (!equal(current.position, old.position) &&
                    !equal(current.position, operation.position))
                    throw new Error(tr("\u8282\u70B9\u4F4D\u7F6E\u51B2\u7A81\uFF0C\u8BF7\u68C0\u67E5\u6700\u65B0\u753B\u5E03"));
                current.position = operation.position;
            }
            for (const [key, value] of Object.entries(operation.data ?? {})) {
                if (!equal(current.data[key], old.data[key]) &&
                    !equal(current.data[key], value))
                    throw new Error(tr("\u53C2\u6570 {value0} \u4FEE\u6539\u51B2\u7A81\uFF0C\u672C\u5730\u8349\u7A3F\u5DF2\u4FDD\u7559", { value0: key }));
                current.data[key] = value;
            }
            for (const key of operation.unsetData ?? []) {
                if (!equal(current.data[key], old.data[key]) && key in current.data)
                    throw new Error(tr("\u53C2\u6570 {value0} \u5220\u9664\u51B2\u7A81\uFF0C\u672C\u5730\u8349\u7A3F\u5DF2\u4FDD\u7559", { value0: key }));
                delete current.data[key];
            }
        }
        else if (operation.type === "set_edges") {
            if (!equal(base.edges, remote.edges) &&
                !equal(operation.edges, remote.edges))
                throw new Error(tr("\u8FDE\u7EBF\u4FEE\u6539\u51B2\u7A81\uFF0C\u672C\u5730\u8349\u7A3F\u5DF2\u4FDD\u7559"));
            result.edges = operation.edges;
        }
    }
    return result;
}
