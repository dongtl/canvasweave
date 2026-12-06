import {t as tr,getLocale,localizedRecord,translateSystemText} from './i18n.ts';
import type { ConversationEvent, Message, Run } from "./generated/contracts";
export interface CanvasFocus {
    nodeId: string;
    nodeIds?: string[];
    assetId?: string;
    version?: number;
    serial: number;
}
export function mergeConversationEvents(taskId: string, previous: ConversationEvent[], incoming: ConversationEvent[]): ConversationEvent[] {
    const byId = new Map<string, ConversationEvent>();
    for (const event of [...previous, ...incoming]) {
        if (event.taskId === taskId && !byId.has(event.id))
            byId.set(event.id, event);
    }
    return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}
export function newCanvasFocus(taskId: string, previous: ConversationEvent[], event: ConversationEvent, source: "history" | "live"): string[] | undefined {
    if (source !== "live" || event.taskId !== taskId || event.type !== "canvas.focus" || previous.some(item => item.id === event.id))
        return;
    const ids = event.nodeIds?.filter(Boolean);
    return ids?.length ? ids : undefined;
}
interface ToolProgress {
    id: string;
    name: string;
    status: "started" | "completed" | "failed" | "resolved";
    problem?: ConversationEvent["problem"];
    text?: string;
    toolCallId?: string;
    relatedRunId?: string;
    commandId?: string;
}
export interface ConversationProgress {
    runId: string;
    createdAt: string;
    finalMessageId?: string;
    text: string;
    tools: ToolProgress[];
    skillReads?: {
        id: string;
        text: string;
    }[];
    statusText?: string;
    preCompletionNote?: {label:string; text:string};
    run?: Run;
}
/** Stored status events are historical; the latest Run determines what is live. */
export function conversationStatusText(progress: ConversationProgress): string | undefined {
    switch (progress.run?.status) {
        case "queued": return tr("\u7B49\u5F85\u6267\u884C");
        case "running": return (progress.statusText && translateSystemText(progress.statusText)) ?? tr("\u6B63\u5728\u5904\u7406");
        case "succeeded": return tr("\u672C\u8F6E\u5904\u7406\u5DF2\u7ED3\u675F");
        case "failed": return tr("\u672C\u8F6E\u5904\u7406\u672A\u5B8C\u6210\uFF0C\u8BF7\u67E5\u770B\u4EFB\u52A1\u8BB0\u5F55\u3002");
        case "unknown": return tr("\u672C\u8F6E\u7ED3\u679C\u5F85\u6838\u5B9E\uFF0C\u8BF7\u67E5\u770B\u4EFB\u52A1\u8BB0\u5F55\u548C\u5DF2\u6709\u6210\u679C\u3002");
        case "interrupted": return tr("\u672C\u8F6E\u5904\u7406\u5DF2\u505C\u6B62");
        default: return progress.statusText ? tr("\u8BE5\u8F6E\u8FD0\u884C\u72B6\u6001\u6682\u4E0D\u53EF\u7528\uFF0C\u8BF7\u67E5\u770B\u4EFB\u52A1\u8BB0\u5F55\u6838\u5B9E\u3002") : undefined;
    }
}
export function conversationProgress(events: ConversationEvent[], messages: Message[], runs: Run[]): ConversationProgress[] {
    const groups = new Map<string, ConversationProgress>();
    for (const event of events) {
        let group = groups.get(event.runId);
        if (!group) {
            group = { runId: event.runId, createdAt: event.createdAt, text: "", tools: [], run: runs.find(run => run.id === event.runId) };
            groups.set(event.runId, group);
        }
        if (event.type === "text.delta")
            group.text += event.text ?? "";
        if (event.type === "status") {
            if (event.toolName === "skill.read" && event.text) {
                group.skillReads ??= [];
                if (!group.skillReads.some(item => item.id === event.id))
                    group.skillReads.push({ id: event.id, text: event.text });
            }
            else if (event.toolName === "delivery.pre_completion_note" && event.text) {
                const separator = event.text.indexOf("\n");
                if (separator >= 0) {
                    group.preCompletionNote ??= {label: event.text.slice(0, separator), text: ""};
                    group.preCompletionNote.text += event.text.slice(separator + 1);
                }
            }
            else
                group.statusText = event.text;
        }
        if (event.type === "tool.started")
            group.tools.push({ id: event.id, name: event.toolName ?? tr("\u5DE5\u5177"), status: "started", text: event.text, toolCallId: event.toolCallId });
        if (event.type === "tool.completed" || event.type === "tool.failed") {
            const tool = group.tools.find(item => event.toolCallId ? item.toolCallId === event.toolCallId : item.name === (event.toolName ?? tr("\u5DE5\u5177")) && item.status === "started");
            const result = { status: event.type === "tool.failed" ? "failed" as const : "completed" as const, text: event.text ?? event.problem?.message, toolCallId: event.toolCallId, relatedRunId: event.relatedRunId, commandId: event.commandId, problem: event.problem };
            if (tool)
                Object.assign(tool, result);
            else
                group.tools.push({ id: event.id, name: event.toolName ?? tr("\u5DE5\u5177"), ...result });
            if (event.type === "tool.completed" && event.toolName === "run_nodes")
                for (const previous of group.tools) {
                    if (previous.toolCallId && event.resolvesToolCallIds?.includes(previous.toolCallId) && previous.problem?.submission === "not_sent" && previous.problem.scope === event.resolutionScope)
                        previous.status = "resolved";
                }
        }
    }
    for (const group of groups.values()) {
        const run = group.run;
        const nextChat = runs.filter(item => ["chat", "resume"].includes(item.operation) && run && item.createdAt > run.createdAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        const finalized = messages.find(message => message.role === "assistant" && (message.runId === group.runId ||
            (!message.runId && run && !["queued", "running"].includes(run.status) && message.text === group.text && message.createdAt >= run.createdAt && (!nextChat || message.createdAt <= nextChat.createdAt))));
        if (finalized) {
            group.text = "";
            group.finalMessageId = finalized.id;
        }
    }
    return [...groups.values()];
}
export function coordinatorConversation(messages: Message[], progress: ConversationProgress[], runs: Run[]) {
    const delegated = new Set(runs.filter(run => run.operation === "delegate").map(run => run.id));
    return {
        messages: messages.filter(message => !message.runId || !delegated.has(message.runId)),
        progress: progress.filter(item => item.run?.operation !== "delegate" && !delegated.has(item.runId)),
    };
}
export type ConversationTimelineItem = {
    kind: "message";
    key: string;
    message: Message;
} | {
    kind: "progress";
    key: string;
    progress: ConversationProgress;
};
/** Keep a run's user message, activity and final answer together even when chats overlap. */
export function conversationTimeline(messages: Message[], progress: ConversationProgress[]): ConversationTimelineItem[] {
    interface Turn {
        key: string;
        createdAt: string;
        messages: Message[];
        progress?: ConversationProgress;
    }
    const turns = new Map<string, Turn>();
    const matchedFinals = new Map(progress.filter(item => item.finalMessageId).map(item => [item.finalMessageId!, item.runId]));
    for (const message of messages) {
        const runId = message.runId ?? matchedFinals.get(message.id);
        const key = runId ? `run:${runId}` : `message:${message.id}`;
        let turn = turns.get(key);
        if (!turn) {
            turn = { key, createdAt: message.createdAt, messages: [] };
            turns.set(key, turn);
        }
        turn.messages.push(message);
    }
    const ordered = [...turns.values()];
    for (const item of progress) {
        const key = `run:${item.runId}`;
        const turn = turns.get(key);
        if (turn) {
            turn.progress = item;
            continue;
        }
        // Events can reach the client before the snapshot containing their user message.
        const orphan: Turn = { key, createdAt: item.createdAt, messages: [], progress: item };
        const index = ordered.findIndex(existing => existing.createdAt > item.createdAt);
        ordered.splice(index < 0 ? ordered.length : index, 0, orphan);
    }
    return ordered.flatMap(turn => {
        const entries: ConversationTimelineItem[] = turn.messages.map(message => ({ kind: "message", key: `message:${message.id}`, message }));
        if (turn.progress) {
            const assistantIndex = turn.messages.findIndex(message => message.role === "assistant");
            entries.splice(assistantIndex < 0 ? entries.length : assistantIndex, 0, { kind: "progress", key: `progress:${turn.progress.runId}`, progress: turn.progress });
        }
        return entries;
    });
}
const toolLabels: Record<string, string> = localizedRecord({
    list_node_definitions: "查询节点目录",
    get_latest_task: "读取最新画布",
    get_node: "读取节点详情",
    get_workflow_operations: "查询编辑操作",
    validate_workflow: "检查工作流",
    patch_workflow: "修改工作流",
    bind_input: "绑定节点输入",
    connect_ports: "连接节点",
    canvas_focus: "定位画布节点",
    run_nodes: "提交节点运行",
    ask_user: "等待补充要求",
    update_task_goal: "更新目标与计划",
    read_canvas_images: "查看画布图片",
    read_canvas_image_versions: "查看图片版本",
    select_canvas_image: "选用画布图片",
    edit_canvas_image: "生成图片修改候选",
    read_delivery_status: "读取交付验收",
    request_delivery_review: "重新审阅已有产物",
    query_available_skills: "查询可用技能",
    list_skill_resources: "查找 Skill",
    read_skill_resource: "读取 Skill 文件",
    save_reusable_skill: "保存 Skill",
    delete_reusable_skill: "删除 Skill",
    read_poster_skill: "读取海报技能",
    find_nodes: "查找节点",
    edit_workflow: "编辑工作流",
    add_review_after: "添加检查节点",
    plan_current_task: "规划当前任务",
    update_image_node: "调整图片节点",
    execute_nodes: "执行节点",
    export_results: "导出结果",
    write_todos: "更新任务计划",
    read_file: "读取文件",
    write_file: "写入文件",
    edit_file: "编辑文件",
    ls: "查看文件目录",
    glob: "查找文件",
    grep: "搜索文件内容",
    task: "委派子任务",
    delegate_agent_task: "安排专家任务",
    list_agent_roles: "查看专家角色",
    read_agent_skill: "读取 Skill",
    read_task_workspace: "查看任务工作区",
    write_workspace_entry: "记录工作区内容",
    submit_task_command: "修改任务画布",
    inspect_asset: "查看素材内容",
    list_workspace_files: "查看材料列表",
    read_workspace_document: "阅读材料内容",
    search_workspace: "搜索材料",
    view_workspace_image: "查看原图",
    compare_workspace_images: "对比图片",
    save_workspace_entry: "保存工作区记录",
});
export function toolLabel(name: string): string {
    return Object.hasOwn(toolLabels, name) ? toolLabels[name] : name;
}
