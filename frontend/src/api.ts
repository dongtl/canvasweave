import {t as tr,getLocale} from './i18n.ts';
import type { Task, Asset, Run, Workflow, GraphOperation, NodeDefinition, NodeRun, ConversationEvent, } from "./generated/contracts";
import { diagnostics, safePath, validRequestId } from "./diagnostics.ts";
import type { AgentResourceChanges, AgentResources, AgentWorkspace } from "./agent-collaboration";
import type { PromptResource, PromptResourceList } from "./prompt-resources";
import type { CanvasRelationship } from './graph';
export interface Snapshot {
    task: Task;
    assets: Asset[];
    runs: Run[];
    nodeRuns: NodeRun[];
    canvasImages: import("./generated/contracts").CanvasImageView[];
    canvasRelationships?: CanvasRelationship[];
}
export class ApiError extends Error {
    status: number;
    code: string;
    requestId?: string;
    details?: Record<string, unknown>;
    constructor(status: number, code: string, message: string, requestId?: string, details?: Record<string, unknown>) {
        super(message);
        this.status = status;
        this.code = code;
        this.requestId = requestId;
        this.details = details;
    }
}
function newRequestId(): string {
    if (globalThis.crypto?.randomUUID)
        return globalThis.crypto.randomUUID();
    if (globalThis.crypto?.getRandomValues) {
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
async function requestResponse(path: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? "GET";
    const started = performance.now();
    const headers = new Headers(init.headers);
    if (!headers.has('Accept-Language')) headers.set('Accept-Language',getLocale());
    if (init.body &&
        !(init.body instanceof FormData) &&
        !headers.has("Content-Type"))
        headers.set("Content-Type", "application/json");
    const suppliedId = headers.get("X-Request-ID");
    const outgoingId = suppliedId && validRequestId(suppliedId) ? suppliedId : newRequestId();
    headers.set("X-Request-ID", outgoingId);
    let response: Response;
    try {
        response = await fetch(path, {
            ...init,
            headers,
        });
    }
    catch (error) {
        diagnostics.record({
            event: "http.failed",
            message: tr("\u7F51\u7EDC\u8BF7\u6C42\u5931\u8D25"),
            requestId: outgoingId,
            path: safePath(path),
            method,
            durationMs: Math.round(performance.now() - started),
        });
        throw error;
    }
    if (!response.ok) {
        const body: unknown = await response.json().catch(() => ({}));
        const error = body && typeof body === "object" && "error" in body
            ? body.error
            : undefined;
        const fields = error && typeof error === "object"
            ? (error as Record<string, unknown>)
            : {};
        const code = typeof fields.code === "string" &&
            /^[A-Za-z0-9_-]{1,64}$/.test(fields.code)
            ? fields.code
            : "REQUEST_FAILED";
        const message = typeof fields.message === "string" && fields.message.length > 0
            ? fields.message
            : tr("\u8BF7\u6C42\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
        const rawId = response.headers.get("X-Request-ID");
        const requestId = rawId && validRequestId(rawId) ? rawId : outgoingId;
        diagnostics.record({
            event: "http.failed",
            message: tr("\u63A5\u53E3\u8BF7\u6C42\u5931\u8D25: {value0}", { value0: code }),
            requestId,
            path: safePath(path),
            method,
            status: response.status,
            durationMs: Math.round(performance.now() - started),
        });
        const details = fields.details && typeof fields.details === "object" && !Array.isArray(fields.details)
            ? fields.details as Record<string, unknown>
            : undefined;
        throw new ApiError(response.status, code, message, requestId, details);
    }
    return response;
}
export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    return (await requestResponse(path, init)).json() as Promise<T>;
}
export interface BinaryDownload { blob: Blob; filename: string }
function downloadFilename(disposition: string | null, fallback: string): string {
    const encoded = disposition?.match(/filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i)?.[1]?.trim();
    const plain = disposition?.match(/filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i);
    let filename = plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]?.trim() ?? fallback;
    if (encoded) try { filename = decodeURIComponent(encoded); } catch { /* Fall back to the plain filename. */ }
    const safe = filename.replace(/^[.\s/\\]+|[.\s]+$/g, '').replace(/[/\\<>:"|?*\u0000-\u001f\u007f]/g, '_').slice(0, 220);
    return safe || 'download';
}
export async function requestBinary(path: string, init: RequestInit = {}, fallbackFilename = 'download'): Promise<BinaryDownload> {
    const response = await requestResponse(path, init);
    return { blob: await response.blob(), filename: downloadFilename(response.headers.get('Content-Disposition'), fallbackFilename) };
}
export type CanvasIntent = {
    kind: "select";
    contentId: string;
    expectedCurrentAssetId: string;
    assetId: string;
} | {
    kind: "edit";
    contentId: string;
    baseAssetId: string;
    prompt: string;
    size?: string;
} | {
    kind: "update";
    contentId: string;
    scopeHash: string;
    modelSelectionToken?: string;
    nodeIds: string[];
} | {
    kind: "retry";
    runId: string;
    nodeIds: string[];
} | ({
    kind: "operation";
} & Omit<import("./generated/contracts").CanvasOperationRequest, "requestId" | "expectedRevision">);
export type CanvasReceipt = {
    task?: Task;
    run?: Run;
    nodeId?: string;
};
export type CanvasSubmit = (intent: CanvasIntent, revision: number, validate?: (snapshot: Snapshot) => void) => Promise<CanvasReceipt>;
export const api = {
    downloadResults: (id: string, input: import('./generated/contracts').DownloadRequest, signal?: AbortSignal) => requestBinary(`/api/tasks/${encodeURIComponent(id)}/downloads`, { method: 'POST', body: JSON.stringify(input), signal }, 'results.zip'),
    downloadAsset: (asset: Pick<Asset, 'id' | 'filename'>, signal?: AbortSignal) => requestBinary(fileUrl(asset), { signal }, downloadFilename(null, asset.filename)),
    modelSettings: () => request<import('./generated/contracts').ModelSettings>('/api/model-settings'),
    createModelConnection: (input:import('./model-connection').ModelConnectionInput) => request<import('./model-connection').ModelConnectionResult>('/api/model-connections',{method:'POST',body:JSON.stringify(input)}),
    modelConnectionGuidance: (input:Pick<import('./model-connection').ModelConnectionInput,'provider'|'mode'|'imageApiFlavor'>&{imageModel:string}) => request<{maxReferenceImages:number|null}>('/api/model-connections/guidance',{method:'POST',body:JSON.stringify(input)}),
    saveModelSettings: (expectedVersion:number,bindings:import('./generated/contracts').ModelBindings,catalogRevision:string) => request<import('./generated/contracts').ModelSettings>('/api/model-settings',{method:'PATCH',body:JSON.stringify({expectedVersion,bindings,catalogRevision})}),
    checkModel: (body:import('./generated/contracts').ModelCheckRequest) => request<import('./generated/contracts').ModelCheck>('/api/model-checks',{method:'POST',body:JSON.stringify(body)}),
    canvasPlan: (id: string, contentId: string) => request<{
        plan: import("./generated/contracts").CanvasUpdatePlan;
    }>(`/api/tasks/${encodeURIComponent(id)}/canvas-updates?${new URLSearchParams({ contentId })}`),
    canvasCommand: (id: string, intent: CanvasIntent, requestId: string, expectedRevision: number) => {
        const { kind, ...fields } = intent;
        let path: string;
        if (intent.kind === "select" || intent.kind === "edit")
            path = `canvas-images/${encodeURIComponent(intent.contentId)}/${kind}`;
        else if (intent.kind === "retry")
            path = `canvas-updates/${encodeURIComponent(intent.runId)}/retry`;
        else
            path = kind === "update" ? "canvas-updates" : "canvas-operations";
        const body = { ...fields, requestId, ...(kind === "retry" ? {} : { expectedRevision }) };
        return request<CanvasReceipt>(`/api/tasks/${encodeURIComponent(id)}/${path}`, { method: "POST", headers: { "X-Request-ID": requestId }, body: JSON.stringify(body) });
    },
    activities: (id: string, query: {
        status?: string;
        query?: string;
        cursor?: string;
    } = {}) => {
        const params = new URLSearchParams(Object.entries(query).filter((entry): entry is [
            string,
            string
        ] => typeof entry[1] === "string"));
        return request<import("./generated/contracts").ActivityList>(`/api/tasks/${encodeURIComponent(id)}/activities?${params}`);
    },
    activity: (id: string, activityId: string) => request<import("./generated/contracts").ActivityDetail>(`/api/tasks/${encodeURIComponent(id)}/activities/${encodeURIComponent(activityId)}`),
    activityDiagnostics: (id: string, activityId: string, cursor?: string) => request<{
        items: Array<{
            id: string;
            createdAt: string;
            type: string;
            message: string;
            runId?: string;
            submission?: string;
            state?: string;
        }>;
        nextCursor?: string;
    }>(`/api/tasks/${encodeURIComponent(id)}/activities/${encodeURIComponent(activityId)}/diagnostics${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
    agentWorkspace: (id: string) => request<AgentWorkspace>(`/api/tasks/${encodeURIComponent(id)}/workspace`),
    stopGoal: (id: string, expectedGoalId?: string) => request<{
        goal: AgentWorkspace["goal"];
    }>(`/api/tasks/${encodeURIComponent(id)}/goal/stop`, { method: "POST", ...(expectedGoalId ? { body: JSON.stringify({ expectedGoalId }) } : {}) }),
    controlAgentTask: (id: string, agentTaskId: string, action: "steer" | "cancel", message?: string) => request<{
        agentTask: AgentWorkspace["agentTasks"][number];
    }>(`/api/tasks/${encodeURIComponent(id)}/agent-tasks/${encodeURIComponent(agentTaskId)}/control`, { method: "POST", body: JSON.stringify({ action, message }) }),
    agentResources: () => request<AgentResources>("/api/agent-resources"),
    saveAgentResources: (changes: AgentResourceChanges) => request<AgentResources>("/api/agent-resources", { method: "PUT", body: JSON.stringify(changes) }),
    tasks: () => request<{
        tasks: Task[];
    }>("/api/tasks"),
    deleteTask: (id: string) => request<{
        deleted: true;
        id: string;
    }>(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }),
    create: (body: {
        requestId?: string;
        title?: string;
        requirement: string;
        outputMode?: "series" | "grid";
        count?: number;
    }) => request<Task>("/api/tasks", { method: "POST", body: JSON.stringify(body) }),
    snapshot: (id: string) => request<Snapshot>(`/api/tasks/${id}`),
    rename: (id:string,expectedRevision:number,title:string) => request<Task>(`/api/tasks/${encodeURIComponent(id)}/name`,{method:'PATCH',body:JSON.stringify({expectedRevision,title})}),
    conversationEvents: (id: string, afterSequence = 0) => request<{
        events: ConversationEvent[];
    }>(`/api/tasks/${encodeURIComponent(id)}/conversation-events?afterSequence=${afterSequence}&limit=500`),
    cancelRun: (id: string) => request<{
        run: Run;
    }>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
    nodeDefinitions: () => request<{
        definitions: NodeDefinition[];
    }>("/api/node-definitions"),
    graph: (id: string, revision: number, operations: GraphOperation[]) => request<Task>(`/api/tasks/${id}/graph`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRevision: revision, operations }),
    }),
    upload: (id: string, files: File[],requestId?:string) => {
        const body = new FormData();
        files.forEach((f) => body.append("files", f));
        return request<{
            assets: Asset[];
            task: Task;
        }>(`/api/tasks/${id}/uploads`, {
            method: "POST",
            ...(requestId?{headers:{'X-Upload-Request-ID':requestId}}:{}),
            body,
        });
    },
    chat: (id: string, message: string, nodeIds: string[], options: Omit<import("./generated/contracts").ChatRequest, 'message' | 'nodeIds'> = {}) => request<{
        run: Run;
    }>(`/api/tasks/${id}/chat`, {
        method: "POST",
        body: JSON.stringify({ message, nodeIds, locale:getLocale(), ...options }),
    }),
    run: (id: string, operation: "generate" | "export", nodeId?: string) => request<Run>(`/api/tasks/${id}/runs`, {
        method: "POST",
        body: JSON.stringify({ operation, nodeId }),
    }),
    execute: (id: string, scope: "node" | "downstream" | "all" = "all", nodeId?: string) => request<Run>(`/api/tasks/${id}/runs`, {
        method: "POST",
        body: JSON.stringify({ operation: "execute", scope, nodeId }),
    }),
    skills: () => request<{
        skills: {
            id: string;
            name: string;
            description: string;
            content: string;
        }[];
    }>("/api/resources/skills"),
    prompts: (query = "", category = "") => {
        const params = new URLSearchParams({ query, category });
        return request<PromptResourceList>(`/api/resources/prompts?${params}`);
    },
    promptResource: (key: string) => request<PromptResource>(`/api/resources/prompts/${encodeURIComponent(key)}`),
    workflows: () => request<{
        workflows: {
            id: string;
            name: string;
            graph: Workflow;
        }[];
    }>("/api/resources/workflows"),
    saveWorkflow: (name: string, graph: Workflow) => request("/api/resources/workflows", {
        method: "POST",
        body: JSON.stringify({ name, graph }),
    }),
};
export function fileUrl(asset: Pick<Asset, "id">) {
    return `/api/assets/${encodeURIComponent(asset.id)}/file`;
}
