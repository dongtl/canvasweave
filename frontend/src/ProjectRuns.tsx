import {t as tr,getLocale,localizedRecord,translateSystemText} from './i18n';
import {useLocale} from './i18n-react';
import { useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, Circle, Clock3, ListChecks, LocateFixed, RefreshCw, Settings2, Square } from "lucide-react";
import type { Asset, NodeRun, Run, Workflow } from "./generated/contracts";
import { NodeRuns } from "./NodeRuns";
import { friendlyRunError } from "./run-notice";
const statusLabels: Record<Run["status"], string> = localizedRecord({ queued: "等待执行", running: "运行中", succeeded: "已完成", failed: "失败", unknown: "状态未知", interrupted: "已停止" });
const operationLabels: Record<Run["operation"], string> = localizedRecord({ chat: "项目对话", delegate: "子任务", resume: "执行结果跟进", extract: "解析素材", generate: "生成图片", export: "导出文件", execute: "运行流程" });
const scopeLabels = localizedRecord({ all: "整个流程", node: "当前节点", downstream: "当前节点及下游" });
function RunStatus({ status }: {
    status: Run["status"];
}) {
    useLocale();
    const Icon = status === "succeeded" ? CheckCircle2 : status === "failed" || status === "unknown" ? AlertCircle : status === "running" || status === "queued" ? Clock3 : Circle;
    return <span className={`status-badge ${status}`}><Icon size={12}/>{statusLabels[status]}</span>;
}
export function ProjectRuns({ runs, nodeRuns, assets, graph, cancelling, onCancel, onRefresh, onInspect, onLocate, onView, initialRunId }: {
    runs: Run[];
    nodeRuns: NodeRun[];
    assets: Asset[];
    graph: Workflow;
    cancelling: string[];
    onCancel(id: string): void;
    onRefresh(): Promise<void>;
    onInspect(nodeId: string): void;
    onLocate(nodeId: string): void;
    onView(asset: Asset): void;
    initialRunId?: string;
}) {
    useLocale();
    const [status, setStatus] = useState("all");
    const [selectedId, setSelectedId] = useState<string | null>(initialRunId ?? null);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState("");
    const active = (run: Run) => run.status === "queued" || run.status === "running";
    const filtered = useMemo(() => runs.filter(run => status === "all" || (status === "active" ? active(run) : run.status === status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [runs, status]);
    const selected = filtered.find(run => run.id === selectedId) ?? filtered[0];
    const executions = selected ? nodeRuns.filter(run => run.runId === selected.id) : [];
    const node = graph.nodes.find(node => node.id === selected?.nodeId);
    const recoveryNodes = graph.nodes.filter(node => node.id === selected?.nodeId || executions.some(run => run.nodeId === node.id && (run.status === "failed" || run.status === "unknown")));
    const title = (run: Run) => graph.nodes.find(node => node.id === run.nodeId)?.data.label ?? operationLabels[run.operation];
    async function refresh() {
        setRefreshing(true);
        setError("");
        try {
            await onRefresh();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setRefreshing(false);
        }
    }
    return <main className="collection-page runs-page">
    <header className="page-heading"><div><h1>{tr("\u8FD0\u884C\u8BB0\u5F55")}</h1><p>{tr("\u68C0\u67E5\u6267\u884C\u72B6\u6001\u3001\u8282\u70B9\u8F93\u5165\u8F93\u51FA\u53CA\u5931\u8D25\u539F\u56E0\u3002")}</p></div><button disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={15} className={refreshing ? "spin" : undefined}/>{tr("\u5237\u65B0\u8BB0\u5F55")}</button></header>
    <div className="collection-toolbar">
      <div className="filter-tabs" aria-label={tr("\u8FD0\u884C\u7B5B\u9009")}>{[["all", tr("\u5168\u90E8"), runs.length], ["active", tr("\u8FDB\u884C\u4E2D"), runs.filter(active).length], ["failed", tr("\u5931\u8D25"), runs.filter(run => run.status === "failed").length], ["succeeded", tr("\u5DF2\u5B8C\u6210"), runs.filter(run => run.status === "succeeded").length]].map(([id, label, count]) => <button key={id} aria-pressed={status === id} onClick={() => setStatus(String(id))}>{label}<span>{count}</span></button>)}</div>
      <select aria-label={tr("\u8FD0\u884C\u72B6\u6001")} value={status} onChange={event => setStatus(event.target.value)}>
        <option value="all">{tr("\u6240\u6709\u72B6\u6001")}</option><option value="active">{tr("\u8FDB\u884C\u4E2D")}</option><option value="queued">{tr("\u7B49\u5F85\u6267\u884C")}</option><option value="running">{tr("\u8FD0\u884C\u4E2D")}</option><option value="succeeded">{tr("\u5DF2\u5B8C\u6210")}</option><option value="failed">{tr("\u5931\u8D25")}</option><option value="unknown">{tr("\u72B6\u6001\u672A\u77E5")}</option><option value="interrupted">{tr("\u5DF2\u505C\u6B62")}</option>
      </select>
    </div>
    {error && <p className="error" role="alert">{translateSystemText(error)}</p>}
    {!runs.length ? <div className="collection-empty"><ListChecks size={34}/><h2>{tr("\u8FD8\u6CA1\u6709\u8FD0\u884C\u8BB0\u5F55")}</h2><p>{tr("\u53D1\u9001\u5BF9\u8BDD\u6216\u8FD0\u884C\u753B\u5E03\u540E\uFF0C")}<br />{tr("\u53EF\u4EE5\u5728\u8FD9\u91CC\u67E5\u770B\u5904\u7406\u8FDB\u5EA6\u548C\u8282\u70B9\u7ED3\u679C\u3002")}</p></div>
            : !filtered.length ? <div className="collection-empty"><ListChecks size={30}/><h2>{tr("\u5F53\u524D\u7B5B\u9009\u4E0B\u6CA1\u6709\u8BB0\u5F55")}</h2><button onClick={() => setStatus("all")}>{tr("\u67E5\u770B\u5168\u90E8\u8BB0\u5F55")}</button></div>
                : <div className="runs-layout">
        <div className="run-index" aria-label={tr("\u8FD0\u884C\u8BB0\u5F55\u5217\u8868")}>{filtered.map(run => <button key={run.id} className={`run-list-item ${selected?.id === run.id ? "selected" : ""}`} aria-pressed={selected?.id === run.id} onClick={() => setSelectedId(run.id)}>
          <span className="run-list-heading"><strong>{title(run)}</strong><RunStatus status={run.status}/></span>
          <span className="run-list-meta">{operationLabels[run.operation]} · {new Date(run.createdAt).toLocaleString(getLocale())}</span>
          {run.cancelRequestedAt && active(run) && <small>{tr("\u6B63\u5728\u7B49\u5F85\u505C\u6B62\u786E\u8BA4")}</small>}
        </button>)}</div>
        {selected && <section className="run-detail" aria-label={tr("\u6267\u884C\u8BE6\u60C5")}>
          <header><div><span className="eyebrow">{tr("\u6267\u884C\u8BE6\u60C5")}</span><h2>{title(selected)}</h2></div><RunStatus status={selected.status}/></header>
          <dl className="run-metadata metadata-list">
            <div><dt>{tr("\u64CD\u4F5C\u4E0E\u8303\u56F4")}</dt><dd>{operationLabels[selected.operation]}{selected.scope && ` · ${scopeLabels[selected.scope]}`}</dd></div>
            <div><dt>{tr("\u5F00\u59CB\u65F6\u95F4")}</dt><dd>{new Date(selected.createdAt).toLocaleString(getLocale())}</dd></div>
            <div><dt>{tr("\u6700\u8FD1\u66F4\u65B0")}</dt><dd>{new Date(selected.updatedAt).toLocaleString(getLocale())}</dd></div>
            <div><dt>{tr("\u8F93\u5165\u753B\u5E03\u7248\u672C")}</dt><dd>R{selected.inputRevision}</dd></div>
          </dl>
          {(selected.error || selected.status === "unknown") && <div className="run-detail-error" role="status"><AlertCircle size={17}/><div><strong>{statusLabels[selected.status]}</strong><p>{friendlyRunError(selected.error, selected.status) || tr("\u5C1A\u672A\u786E\u8BA4\u6267\u884C\u7ED3\u679C\uFF0C\u8BF7\u5148\u68C0\u67E5\u8BB0\u5F55\u4E0E\u5DF2\u6709\u6587\u4EF6\u3002")}</p>{selected.status === "unknown" && <small>{tr("\u5148\u786E\u8BA4\u672C\u6B21\u8BF7\u6C42\u662F\u5426\u5DF2\u6267\u884C\uFF0C\u518D\u51B3\u5B9A\u540E\u7EED\u64CD\u4F5C\u3002")}</small>}</div></div>}
          <div className="run-detail-actions">
            {active(selected) && <button className="stop-run" disabled={cancelling.includes(selected.id) || !!selected.cancelRequestedAt} onClick={() => onCancel(selected.id)}><Square size={13}/>{cancelling.includes(selected.id) || selected.cancelRequestedAt ? tr("\u6B63\u5728\u505C\u6B62\u2026") : tr("\u505C\u6B62\u672C\u6B21\u8FD0\u884C")}</button>}
            {node && <button onClick={() => onLocate(node.id)}><LocateFixed size={15}/>{tr("\u5B9A\u4F4D\u5230\u753B\u5E03")}</button>}
            {recoveryNodes.map(node => <button key={node.id} onClick={() => onInspect(node.id)}><Settings2 size={15}/>{tr("\u68C0\u67E5\u8282\u70B9\u53C2\u6570")}{recoveryNodes.length > 1 && ` · ${node.data.label}`}</button>)}
          </div>
          {selected.message && <section className="run-request"><h3>{tr("\u672C\u6B21\u8981\u6C42")}</h3><p>{selected.message}</p></section>}
          <section className="run-node-records"><h3>{tr("\u8282\u70B9\u6267\u884C\u8BB0\u5F55 ")}<span>{executions.length}</span></h3>
            {executions.length ? <NodeRuns runs={executions} assets={assets} nodeLabels={Object.fromEntries(graph.nodes.map(node => [node.id, node.data.label]))} onView={onView}/> : <p className="subtle">{active(selected) ? tr("\u7B49\u5F85\u8282\u70B9\u6267\u884C\u8BB0\u5F55\uFF0C\u72B6\u6001\u4F1A\u81EA\u52A8\u66F4\u65B0\u3002") : tr("\u672C\u6B21\u8FD0\u884C\u6CA1\u6709\u8282\u70B9\u6267\u884C\u8BB0\u5F55\uFF0C\u53EF\u7ED3\u5408\u5BF9\u8BDD\u548C\u6267\u884C\u4FE1\u606F\u67E5\u770B\u3002")}</p>}
          </section>
          <details className="technical-details"><summary>{tr("\u6267\u884C\u4FE1\u606F")}</summary><dl className="metadata-list"><div><dt>{tr("\u8FD0\u884C ID")}</dt><dd>{selected.id}</dd></div>{selected.nodeId && <div><dt>{tr("\u8282\u70B9 ID")}</dt><dd>{selected.nodeId}{!node && tr("\uFF08\u8282\u70B9\u5DF2\u5220\u9664\uFF09")}</dd></div>}{selected.parentRunId && <div><dt>{tr("\u4E0A\u7EA7\u8FD0\u884C ID")}</dt><dd>{selected.parentRunId}</dd></div>}</dl></details>
        </section>}
      </div>}
    {!!filtered.length && <footer className="collection-count" role="status">{tr("\u663E\u793A ")}{filtered.length}{tr(" \u6761\u8BB0\u5F55 \u00B7 \u6267\u884C\u72B6\u6001\u81EA\u52A8\u66F4\u65B0")}</footer>}
  </main>;
}
