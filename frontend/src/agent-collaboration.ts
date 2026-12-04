import {t as tr,getLocale,localizedRecord} from './i18n.ts';
import type { AcceptanceContract, DeliveryReport, DeliveryStatus, TaskEvent, TaskWorkspace } from "./generated/contracts";
export type AgentWorkspace = TaskWorkspace;
export interface VersionedInstruction {
    name: string;
    content: string;
    version: string;
}
export interface VersionedRole {
    id: string;
    name: string;
    description: string;
    instructions: string;
    tools: string[];
    skills: string[];
    version: string;
}
export interface VersionedSkill {
    id: string;
    name: string;
    description: string;
    content: string;
    files: {
        path: string;
        content: string;
    }[];
    version: string;
    enabled?: boolean;
    source?: string;
    status?: string;
    scriptExecution?: string;
}
export interface AgentResources {
    instructions: VersionedInstruction[];
    roles: VersionedRole[];
    skills: VersionedSkill[];
}
export interface AgentResourceChanges {
    instructions?: VersionedInstruction[];
    roles?: VersionedRole[];
    skills?: (Omit<VersionedSkill, "version"> & {
        version?: string;
    })[];
    deleteSkills?: {
        id: string;
        expectedVersion: string;
    }[];
}
export function shortResourceVersion(version: string | number) { return String(version).slice(0, 8); }
export const goalStatusLabel = (status: string) => ({ active: tr("\u8FDB\u884C\u4E2D"), analyzing: tr("\u5206\u6790\u4E2D"), working: tr("\u5904\u7406\u4E2D"), waiting_run: tr("\u7B49\u5F85\u6267\u884C"), waiting_user: tr("\u7B49\u5F85\u53CD\u9988"), deliverable: tr("\u5F85\u4EA4\u4ED8"), completed: tr("\u5DF2\u5B8C\u6210"), stopped: tr("\u5DF2\u505C\u6B62") } as Record<string, string>)[status] ?? status;
export const agentStatusLabel = (status: string) => ({ waiting_dependencies: tr("\u7B49\u5F85\u4F9D\u8D56"), queued: tr("\u5DF2\u6392\u961F"), running: tr("\u5904\u7406\u4E2D"), needs_adjustment: tr("\u9700\u8981\u8C03\u6574"), succeeded: tr("\u5DF2\u5B8C\u6210"), failed: tr("\u5931\u8D25"), cancelled: tr("\u5DF2\u53D6\u6D88") } as Record<string, string>)[status] ?? status;
export const agentRoleLabel = (role: string) => ({ general: tr("\u901A\u7528\u5DE5\u4F5C\u8005"), research: tr("\u8D44\u6599\u5206\u6790"), visual: tr("\u89C6\u89C9\u5206\u6790"), planning: tr("\u5185\u5BB9\u7B56\u5212"), workflow: tr("\u6D41\u7A0B\u7F16\u6392"), review: tr("\u7ED3\u679C\u68C0\u67E5"), diagnosis: tr("\u95EE\u9898\u8BCA\u65AD") } as Record<string, string>)[role] ?? role;
export function currentGoalTasks(workspace: AgentWorkspace) { return workspace.goal ? workspace.agentTasks.filter(item => item.goalId === workspace.goal?.id) : []; }
function acceptanceChanges(previous: AcceptanceContract, current: AcceptanceContract) {
    const changes: string[] = [];
    const currentItems = new Map(current.items.map(item => [item.id, item]));
    const previousIds = new Set(previous.items.map(item => item.id));
    for (const old of previous.items) {
        const item = currentItems.get(old.id);
        if (!item) {
            changes.push(tr("\u79FB\u9664\u4EA4\u4ED8\u9879\u300C{value0}\u300D", { value0: old.description }));
            continue;
        }
        const name = item.description;
        if (old.description !== name)
            changes.push(tr("\u4EA4\u4ED8\u9879\u300C{value0}\u300D\u6539\u4E3A\u300C{value1}\u300D", { value0: old.description, value1: name }));
        if (old.expectedCount !== item.expectedCount)
            changes.push(tr("{value0}\u7684\u9884\u671F\u6570\u91CF\u7531 {value1} \u6539\u4E3A {value2}", { value0: name, value1: old.expectedCount, value2: item.expectedCount }));
        if (old.role !== item.role)
            changes.push(tr("{value0}\u6539\u4E3A{value1}", { value0: name, value1: item.role === "final" ? tr("\u6700\u7EC8\u4EA4\u4ED8\u9879") : tr("\u4E2D\u95F4\u4EA4\u4ED8\u9879") }));
        if (old.mediaType !== item.mediaType)
            changes.push(tr("{value0}\u7684\u4EA7\u7269\u7C7B\u578B\u5DF2\u8C03\u6574", { value0: name }));
        if (old.production !== item.production)
            changes.push(tr("{value0}\u6539\u4E3A{value1}", { value0: name, value1: item.production === "independent" ? tr("\u72EC\u7ACB\u5236\u4F5C") : tr("\u6279\u91CF\u5236\u4F5C") }));
        if (JSON.stringify(old.inputItemIds ?? []) !== JSON.stringify(item.inputItemIds ?? []))
            changes.push(tr("{value0}\u7684\u6765\u6E90\u8981\u6C42\u5DF2\u8C03\u6574", { value0: name }));
        const currentChecks = new Map(item.checks.map(check => [check.id, check]));
        const previousChecks = new Set(old.checks.map(check => check.id));
        for (const before of old.checks) {
            const after = currentChecks.get(before.id);
            if (!after)
                changes.push(tr("{value0}\u79FB\u9664\u6761\u4EF6\u300C{value1}\u300D", { value0: name, value1: before.description }));
            else if (before.description !== after.description)
                changes.push(tr("{value0}\u7684\u6761\u4EF6\u300C{value1}\u300D\u6539\u4E3A\u300C{value2}\u300D", { value0: name, value1: before.description, value2: after.description }));
            else if (JSON.stringify(before) !== JSON.stringify(after))
                changes.push(tr("{value0}\u7684\u6761\u4EF6\u300C{value1}\u300D\u8C03\u6574\u4E86\u68C0\u67E5\u65B9\u5F0F", { value0: name, value1: after.description }));
        }
        for (const check of item.checks)
            if (!previousChecks.has(check.id))
                changes.push(tr("{value0}\u65B0\u589E\u6761\u4EF6\u300C{value1}\u300D", { value0: name, value1: check.description }));
    }
    for (const item of current.items)
        if (!previousIds.has(item.id))
            changes.push(tr("\u65B0\u589E\u4EA4\u4ED8\u9879\u300C{value0}\u300D\uFF08\u9884\u671F {value1} \u4EF6\uFF09", { value0: item.description, value1: item.expectedCount }));
    return changes;
}
export function latestAcceptanceChanges(events: TaskEvent[], goalId: string) {
    const updates = events.filter(event => event.goalId === goalId && event.type === "goal.acceptance_updated")
        .sort((left, right) => right.sequence - left.sequence);
    for (const event of updates) {
        const data = event.data as {
            previous?: AcceptanceContract;
            acceptance?: AcceptanceContract;
        } | null;
        if (!data?.previous || !data.acceptance)
            continue;
        const changes = acceptanceChanges(data.previous, data.acceptance);
        if (changes.length)
            return changes;
    }
    return [];
}
const reviewLabels: Record<DeliveryStatus, string> = localizedRecord({
    needs_plan: "待补充交付计划", waiting_run: "等待产物", reviewing: "审阅中",
    needs_adjustment: "验收未通过 · 草稿", not_checked: "未检查完整 · 草稿", ready: "已验收",
});
const itemReviewLabels: Record<DeliveryStatus, string> = localizedRecord({
    needs_plan: "待补充计划", waiting_run: "等待生成", reviewing: "审阅中",
    needs_adjustment: "未通过", not_checked: "未检查", ready: "已验收",
});
export function deliveryPresentation(report: DeliveryReport | undefined, goalId: string) {
    if (!report || report.goalId !== goalId)
        return undefined;
    const generatedImages = new Set(report.items.flatMap(item => item.outputs
        .filter(output => output.assetId && output.mimeType?.startsWith("image/")).map(output => output.assetId))).size;
    const coverageFindings = report.session?.reviews.flatMap(review => review.results
        .filter(result => result.itemId === "__goal__" && result.checkId === "requirement_coverage" && result.verdict === "not_checked")
        .flatMap(result => result.findings)) ?? [];
    return {
        generatedImages,
        reviewLabel: reviewLabels[report.status],
        issues: [...new Set([...report.issues.map(issue => issue.message), ...coverageFindings])],
        items: report.items.map(item => ({
            id: item.id,
            description: item.description,
            label: itemReviewLabels[item.status],
            findings: [...new Set([...item.findings, ...item.checks.filter(check => check.verdict !== "passed").flatMap(check => check.findings)])],
        })),
    };
}
export function goalPlanText(plan: unknown): string {
    if (typeof plan === "string")
        return plan;
    if (Array.isArray(plan))
        return plan.map(item => typeof item === "string" ? item : typeof item === "object" && item && "title" in item ? String(item.title) : "").filter(Boolean).join(" → ");
    if (plan && typeof plan === "object" && "summary" in plan)
        return String(plan.summary);
    return "";
}
