import {t as tr,getLocale,localizedRecord} from './i18n.ts';
import type { NodeRun, Run, Workflow } from "./generated/contracts";
import { nodeExecution } from "./node-execution.ts";
const operations: Record<string, string> = localizedRecord({
    chat: "助手对话", extract: "资料处理", generate: "图片生成", export: "导出", execute: "节点执行",
    delegate: "专家处理", resume: "执行结果跟进",
});
const messages: Record<string, string> = localizedRecord({
    "Agent execution failed; check server logs": "处理未完成，已保存内容仍然保留。",
    "Agent request timed out or connection was interrupted; verify before retrying": "与执行服务的连接中断，处理结果需要核实。",
    "Cancelled before dispatch": "已取消排队。",
    "Run cancelled": "已停止。",
    "Agent is stopping": "执行服务正在停止。",
    "Image model rejected the request": "生图服务拒绝了本次请求，该历史记录未保存具体拒绝原因。请核对参数与服务商记录后再决定是否重试。",
    "Text model rejected the request": "文本模型拒绝了本次请求，请检查输入内容和模型配置。",
});
export function friendlyRunError(error: string | undefined, status?: string): string {
    let detail = error?.trim() ?? "";
    if (Object.hasOwn(messages, detail))
        detail = messages[detail];
    if (/Traceback|\n\s*at\s|File ["'].*["'], line \d|\n.*(?:Error|Exception):/.test(detail))
        detail = tr("\u5904\u7406\u672A\u5B8C\u6210\uFF0C\u5DF2\u4FDD\u5B58\u5185\u5BB9\u4ECD\u7136\u4FDD\u7559\u3002");
    const textModerationCode = detail.match(/(?:^|[^A-Za-z0-9_.-])(InputTextSensitiveContentDetected(?:\.[A-Za-z0-9_-]+)*)(?=$|[^A-Za-z0-9_.-])/)?.[1];
    if (textModerationCode && textModerationCode.length <= 64) {
        const requestId = detail.match(/(?:请求ID|Request ID)[：:]\s*([A-Za-z0-9_-]{1,128})(?![A-Za-z0-9_-])/i)?.[1];
        detail = tr("\u672C\u6B21\u751F\u56FE\u7684\u8F93\u5165\u6587\u672C\u672A\u901A\u8FC7\u5185\u5BB9\u5BA1\u6838\u3002\u670D\u52A1\u5546\u672A\u63D0\u4F9B\u5177\u4F53\u547D\u4E2D\u7684\u8BCD\u53E5\uFF0C\u8BF7\u67E5\u770B\u672C\u6B21\u751F\u56FE\u63D0\u793A\u8BCD\u5E76\u6309\u5E73\u53F0\u89C4\u5219\u68C0\u67E5\u5185\u5BB9\u3002 \u9519\u8BEF\u7801\uFF1A{value0}\u3002", { value0: textModerationCode }) + (requestId ? tr(" \u8BF7\u6C42ID\uFF1A{value0}\u3002", { value0: requestId }) : "");
    }
    if (status === "unknown" && !/核实|verif(?:y|ication|ied)/i.test(detail))
        detail = tr("{value0} \u8BF7\u5148\u6838\u5B9E\u5904\u7406\u7ED3\u679C\uFF0C\u518D\u51B3\u5B9A\u662F\u5426\u91CD\u8BD5\u3002", { value0: detail }).trim();
    return detail.slice(0, 600);
}
export function runNotice(runs: Run[], records: NodeRun[] = [], graph?: Workflow) {
    const newestFirst = runs.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const run = newestFirst.find(item => !["delegate", "resume"].includes(item.operation) && ["failed", "unknown", "interrupted"].includes(item.status));
    if (!run)
        return;
    const historical = newestFirst.find(item => item.operation === run.operation)?.id !== run.id;
    const nodeRecord = records.filter(item => item.runId === run.id && ["failed", "unknown"].includes(item.status))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    const nodeId = nodeRecord?.nodeId ?? run.nodeId;
    const node = graph?.nodes.find(item => item.id === nodeId);
    const state = node && graph ? nodeExecution(node.id, graph, records, runs) : undefined;
    return {
        run,
        title: `${historical ? tr("\u6B64\u524D\u7684") : ""}${run.status === "interrupted" ? tr("\u8FD0\u884C\u5DF2\u505C\u6B62") : run.status === "unknown" ? tr("\u8FD0\u884C\u7ED3\u679C\u5C1A\u672A\u786E\u8BA4") : tr("\u8FD0\u884C\u5931\u8D25")}`,
        operation: operations[run.operation],
        detail: friendlyRunError(nodeRecord?.error ?? run.error, run.status),
        nodeId,
        nodeLabel: node?.data.label ?? nodeId,
        nodeExists: Boolean(node),
        historical,
        canRetry: !historical && run.status === "failed" && Boolean(state?.canRun),
    };
}
