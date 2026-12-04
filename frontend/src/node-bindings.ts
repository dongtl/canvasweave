import {t as tr,getLocale} from './i18n.ts';
import type { CollectionValue, GraphOperation, InputValue, NodeDefinition, Workflow, WorkflowNode } from "./generated/contracts";
import { inputSelectors, upstreamOutputs, type VariableOption } from "./node-model.ts";
import { mergeNodeEdit } from "./graph.ts";
export type SourcePortSelection = string | Record<string, string>;
export type SourcePorts = Record<string, SourcePortSelection>;
export function beginCollection(value?: InputValue): CollectionValue {
    if (value?.type === "collection")
        return value;
    if (value?.type === "ref" || (value?.type === "constant" && value.content !== undefined &&
        (!Array.isArray(value.content) || value.content.length > 0)))
        return { type: "collection", content: [value] };
    return { type: "collection", content: [] };
}
export function editCollectionMember(value: CollectionValue, index: number, member?: CollectionValue["content"][number]): CollectionValue {
    const content = [...value.content];
    content.splice(index, 1, ...(member ? [member] : []));
    return { type: "collection", content };
}
export function bindingOutputs(graph: Workflow, nodeId: string, definitions: NodeDefinition[]): VariableOption[] {
    const blocked = new Set([nodeId]);
    const pending = [nodeId];
    while (pending.length) {
        const next = pending.pop();
        for (const edge of graph.edges)
            if (edge.sourceNodeID === next && !blocked.has(edge.targetNodeID)) {
                blocked.add(edge.targetNodeID);
                pending.push(edge.targetNodeID);
            }
    }
    // Reuse the output schema traversal; these synthetic edges only select candidates.
    return upstreamOutputs({ ...graph, edges: graph.nodes.filter(node => !blocked.has(node.id)).map(node => ({ sourceNodeID: node.id, targetNodeID: nodeId })) }, nodeId, definitions);
}
export function bindingBranch(graph: Workflow, nodeId: string, sourceId: string | undefined, definitions: NodeDefinition[]): {
    ports: Array<{
        id: string;
        label: string;
    }>;
    required: boolean;
} {
    const source = graph.nodes.find(node => node.id === sourceId);
    const ports = source ? definitions.find(item => item.type === source.type && item.version === (source.definitionVersion ?? 1))?.ports ?? [] : [];
    const ancestors = new Set<string>();
    const pending = [nodeId];
    while (pending.length) {
        const next = pending.pop();
        for (const edge of graph.edges)
            if (edge.targetNodeID === next && !ancestors.has(edge.sourceNodeID)) {
                ancestors.add(edge.sourceNodeID);
                pending.push(edge.sourceNodeID);
            }
    }
    return { ports, required: ports.length > 0 && Boolean(sourceId) && !ancestors.has(sourceId!) };
}
export function sharedInputOperations(graph: Workflow, operations: GraphOperation[]): GraphOperation[] {
    if (graph.schemaVersion !== 2)
        return operations;
    return operations.flatMap(operation => {
        if (operation.type !== "update_node" || !operation.data?.inputsValues)
            return [operation];
        const node = graph.nodes.find(item => item.id === operation.id);
        if (!node)
            return [operation];
        const edits = nodeEditOperations(node, node, operation.data);
        if (operation.position || operation.unsetData?.length)
            edits.push({ type: "update_node", id: operation.id, ...(operation.position ? { position: operation.position } : {}), ...(operation.unsetData?.length ? { unsetData: operation.unsetData } : {}) });
        return edits;
    });
}
/** Build one atomic API batch; the server owns dependency and cycle validation. */
export function nodeEditOperations(original: WorkflowNode, latest: WorkflowNode, changes: Record<string, unknown>, sourcePorts: SourcePorts = {}, graph?: Workflow): GraphOperation[] {
    const data: Record<string, unknown> = { ...changes };
    const operations: GraphOperation[] = [];
    const edges = [...(graph?.edges ?? [])];
    for (const group of ["inputsValues", "config"] as const) {
        if (!(group in data))
            continue;
        const before = (original.data[group] ?? {}) as Record<string, unknown>;
        const after = (data[group] ?? {}) as Record<string, unknown>;
        const current = (latest.data[group] ?? {}) as Record<string, unknown>;
        const merged = { ...current };
        let patch = false;
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            const portSelection = group === "inputsValues" ? sourcePorts[key] : undefined;
            const hasPort = typeof portSelection === "object" ? Object.values(portSelection).some(Boolean) : Boolean(portSelection);
            if (JSON.stringify(before[key]) === JSON.stringify(after[key]) && !hasPort)
                continue;
            if (JSON.stringify(current[key]) !== JSON.stringify(before[key]) && JSON.stringify(current[key]) !== JSON.stringify(after[key]))
                throw new Error(tr("\u53C2\u6570 {value0} \u4FEE\u6539\u51B2\u7A81\uFF0C\u672C\u5730\u8349\u7A3F\u5DF2\u4FDD\u7559", { value0: key }));
            const value = after[key];
            if (group === "inputsValues" && value !== undefined) {
                const binding = value as InputValue;
                if (graph && binding.type === "collection" && typeof portSelection === "object") {
                    for (const [sourceNodeID] of inputSelectors(binding)) {
                        const sourcePortID = Object.hasOwn(portSelection, sourceNodeID) ? portSelection[sourceNodeID] : undefined;
                        if (sourcePortID && !edges.some(edge => edge.sourceNodeID === sourceNodeID && edge.targetNodeID === original.id && edge.sourcePortID === sourcePortID))
                            edges.push({ sourceNodeID, targetNodeID: original.id, sourcePortID });
                    }
                }
                const sourcePortID = binding.type === "ref" && typeof portSelection === "string" ? portSelection : undefined;
                operations.push({ type: "bind_input", id: original.id, inputName: key, value: binding, ...(sourcePortID ? { sourcePortID } : {}) });
            }
            else {
                if (value === undefined)
                    delete merged[key];
                else
                    merged[key] = value;
                patch = true;
            }
        }
        if (patch)
            data[group] = merged;
        else
            delete data[group];
    }
    const topLevel = { ...data };
    delete topLevel.inputsValues;
    delete topLevel.config;
    mergeNodeEdit(original.data, latest.data, topLevel);
    if (Object.keys(data).length)
        operations.unshift({ type: "update_node", id: original.id, data });
    if (graph && edges.length > graph.edges.length)
        operations.unshift({ type: "set_edges", edges });
    return operations;
}
