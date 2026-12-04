import {t as tr,getLocale,localizedRecord} from './i18n.ts';
import type { AssetRef, CanvasChatRef, CanvasImageView, CanvasImageVersion, CanvasUpdateItem, Workflow, WorkflowEdge, NodeRun, Run, TaskEvent } from "./generated/contracts";
export const originLabels: Record<CanvasImageVersion["origin"], string> = localizedRecord({
    generated: "AI 生成", upload: "上传图片", edit: "AI 修改", layout: "本地排版", extracted: "文档提取",
});
export function selectedImages(images: CanvasImageView[], ids: string[]) {
    const byId = new Map(images.map(image => [image.id, image]));
    return ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
}
export function toggleImage(ids: string[], id: string, multiple: boolean) {
    if (!multiple)
        return [id];
    return ids.includes(id) ? ids.filter(old => old !== id) : [...ids, id];
}
export function imageContext(images: CanvasImageView[]): AssetRef[] {
    return images.map(({ current }) => ({ assetId: current.assetId, ...(current.assetVersion !== undefined ? { version: current.assetVersion } : {}) }));
}
export function previewVersion(image: CanvasImageView, assetId: string) {
    return image.versions.find(version => version.assetId === assetId);
}
export function changeScope(items: CanvasUpdateItem[], selected: string[], id: string, include: boolean) {
    const ids = new Set(selected), visited = new Set<string>();
    function change(nodeId: string): boolean {
        const item = items.find(row => row.nodeId === nodeId);
        if (!item || visited.has(nodeId))
            return true;
        visited.add(nodeId);
        if (include) {
            if (item.blockedReason || !item.dependencies.every(change))
                return false;
            ids.add(nodeId);
        }
        else {
            ids.delete(nodeId);
            items.filter(row => row.dependencies.includes(nodeId)).forEach(row => change(row.nodeId));
        }
        return true;
    }
    if (!change(id))
        return selected;
    return items.filter(row => ids.has(row.nodeId)).map(row => row.nodeId);
}
export function contentGraph(graph: Workflow): Workflow {
    const nodes = graph.nodes.filter(node => node.data.canvasRole !== "candidate");
    const ids = new Set(nodes.map(node => node.id));
    return { ...graph, nodes, edges: graph.edges.filter(edge => ids.has(edge.sourceNodeID) && ids.has(edge.targetNodeID)) };
}
function edgeKey(edge: WorkflowEdge) {
    return JSON.stringify([edge.sourceNodeID, edge.targetNodeID, edge.sourcePortID ?? "", edge.targetPortID ?? ""]);
}
export function restoreContentGraph(graph: Workflow, visible: Workflow): Workflow {
    const changes = new Map(visible.nodes.map(node => [node.id, node]));
    const nodes = graph.nodes.flatMap(node => {
        if (node.data.canvasRole === "candidate")
            return [node];
        const updated = changes.get(node.id);
        changes.delete(node.id);
        return updated ? [updated] : [];
    }).concat([...changes.values()]);
    const ids = new Set(nodes.map(node => node.id));
    const hidden = new Set(nodes.filter(node => node.data.canvasRole === "candidate").map(node => node.id));
    const nextEdges = new Map(visible.edges.map(edge => [edgeKey(edge), edge]));
    const edges = graph.edges.filter(edge => {
        if (hidden.has(edge.sourceNodeID) || hidden.has(edge.targetNodeID))
            return ids.has(edge.sourceNodeID) && ids.has(edge.targetNodeID);
        return nextEdges.delete(edgeKey(edge));
    }).concat([...nextEdges.values()]);
    return { ...graph, nodes, edges };
}
export const runStateLabels = localizedRecord({ queued: "已排队", running: "处理中", succeeded: "已完成", failed: "失败", unknown: "结果待核实", interrupted: "已停止", skipped: "已跳过" });
export function retryableRows(run: Run, runs: Run[], records: NodeRun[]) {
    if (run.canvasAction?.kind !== "update" || !["failed", "interrupted", "unknown"].includes(run.status))
        return [];
    function family(r: Run) {
        const seen = new Set<string>();
        while (r.canvasAction?.retryOf && !seen.has(r.id)) {
            seen.add(r.id);
            const parent = runs.find(p => p.id === r.canvasAction?.retryOf);
            if (!parent)
                break;
            r = parent;
        }
        return r.id;
    }
    const siblings = runs.filter(other => other.id !== run.id && family(other) === family(run));
    return (run.targetNodeIds ?? []).filter(id => {
        const rows = records.filter(r => r.nodeId === id && r.runId === run.id);
        return rows.length > 0 && rows.every(r => r.status === "failed") && !siblings.some(other => other.targetNodeIds?.includes(id) && (["running", "queued", "unknown"].includes(other.status) ||
            records.some(r => r.runId === other.id && r.nodeId === id && ["succeeded", "running", "unknown"].includes(r.status))));
    });
}
export function knownReceipt(attempt: {
    taskId: string;
    requestId: string;
    kind: string;
}, events: TaskEvent[], runs: Run[]) {
    const event = events.find(e => e.taskId === attempt.taskId && e.commandId === attempt.requestId && e.type === "canvas." + attempt.kind);
    if (!event)
        return;
    if (!event.runId)
        return {};
    const run = runs.find(r => r.id === event.runId && r.taskId === attempt.taskId);
    if (run)
        return { run };
}
export function unresolvedEdit(contentId: string, runs: Run[], records: NodeRun[]) {
    return runs.filter(run => run.canvasAction?.kind === "edit" && run.canvasAction.contentId === contentId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .find(run => ["queued", "running", "unknown"].includes(run.status) || records.some(row => row.runId === run.id && ["running", "unknown"].includes(row.status)));
}
/** Ordered positions can share immutable bytes. Attach those bytes once. */
export function chatImageRefs(images: CanvasImageView[]) {
    const refs = imageContext(images);
    const canvasContext: CanvasChatRef[] = refs.map((ref, index) => ({ ...ref, contentId: images[index].id }));
    return { canvasContext, contextRefs: [...new Map(refs.map(ref => [ref.assetId, ref])).values()] };
}
export function displayedImageTarget(slots: CanvasImageView[], focusedAssetId?: string) {
    if (focusedAssetId) {
        const matches = slots.filter(view => view.versions.some(v => v.assetId === focusedAssetId));
        return { assetId: focusedAssetId, contentId: matches.length === 1 ? matches[0].id : undefined };
    }
    if (slots.length === 1)
        return { assetId: slots[0].current.assetId, contentId: slots[0].id };
}
export function revealRelations(graph: Workflow, ids: string[]) {
    return graph.nodes.some(node => ids.includes(node.id) && node.data.canvasRole === "candidate");
}
export function candidatePrompt(version: CanvasImageVersion, records: NodeRun[]) {
    const rows = records.filter(row => row.status === "succeeded" && row.nodeId === version.producerNodeId &&
        Array.isArray(row.outputs?.images) && row.outputs.images.some(ref => ref?.assetId === version.assetId));
    if (rows.length === 1 && typeof rows[0].inputs.prompt === "string")
        return rows[0].inputs.prompt;
}
