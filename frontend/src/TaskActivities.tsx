import {RecoveryBanner} from './RecoveryBanner';
import {activityStageTitle} from './activity-stage';
import {t as tr,getLocale,localizedRecord,translateSystemText} from './i18n';
import {useLocale} from './i18n-react';
import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, CheckCircle2, ChevronDown, ChevronUp, Clock3, FileImage, FileText, RefreshCw, Search, Square } from "lucide-react";
import { api } from "./api";
import type { ActivityDetail, ActivityIssue, ActivityOutput, ActivitySource, ActivityStatus, ActivitySummary, DeliveryReviewMode, Message } from "./generated/contracts";
import { activityLocation, activityUrl, createActivityRequestGuard, type ActivityLocation } from "./activity-navigation";
import "./TaskActivities.css";
export const activityStatusLabels: Record<ActivityStatus, string> = localizedRecord({ queued: "等待执行", running: "进行中", reviewing: "检查中", needs_input: "待补充", needs_adjustment: "待调整", not_checked: "待检查", needs_verification: "待核实", ready: "结果已就绪", needs_plan: "待规划", succeeded: "已完成", failed: "未完成", interrupted: "已停止" });
const runLabels: Record<string, string> = localizedRecord({ chat: "理解与沟通", execute: "执行画布", resume: "检查与跟进", delegate: "子任务", generate: "制作图像", extract: "读取素材", export: "导出文件" });
const sourceLabels: Record<ActivitySource["role"], string> = localizedRecord({ uploaded: "已上传", read: "已有读取记录", text_input: "文本输入来源", image_input: "图像输入已提交", unknown: "实际用途未确认" });
const stageLabels: Record<string, string> = localizedRecord({ planned: "未开始", queued: "等待执行", running: "进行中", succeeded: "已完成", failed: "未完成", unknown: "待核实", interrupted: "已停止", needs_adjustment: "输入已变化，待调整", not_recorded: "未记录执行" });
const formatTime = (value: string) => new Date(value).toLocaleString(getLocale(), { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const versionLabel = (version: string | number) => typeof version === "number" ? `V${version}` : version.length > 20 ? tr("\u5DF2\u4FDD\u5B58\u7248\u672C") : version;
export function ActivityStatusBadge({ status }: {
    status: ActivityStatus;
}) { useLocale(); return <span className={`activity-status ${status}`}>{status === "succeeded" ? <CheckCircle2 size={13}/> : status === "running" || status === "reviewing" ? <Clock3 size={13}/> : null}{activityStatusLabels[status]}</span>; }
export function CurrentActivitySummary({ activity, onDetails, onStop }: {
    activity: ActivityDetail;
    onDetails(): void;
    onStop(): Promise<void>;
}) {
    useLocale();
    const [pending, setPending] = useState(false), [error, setError] = useState("");
    const [expanded, setExpanded] = useState(false);
    const bodyId = useId();
    const toggleLabel = expanded ? tr("\u6536\u8D77\u4EFB\u52A1\u6458\u8981") : tr("\u5C55\u5F00\u4EFB\u52A1\u6458\u8981");
    return <section className="current-activity" aria-label={tr("\u5F53\u524D\u4EFB\u52A1\u6458\u8981")}>
    <div className="current-activity-bar">
      <ActivityStatusBadge status={activity.status}/>
      <span className="activity-compact-counts">{activity.outputCount}{tr(" \u9879\u6210\u679C \u00B7 ")}{activity.pendingIssueCount}{tr(" \u9879\u5F85\u5904\u7406")}</span>
      {activity.openQuestions.length > 0 && <span className="activity-attention" title={tr("\u6709\u5F85\u56DE\u7B54\u7684\u95EE\u9898")}>{activity.openQuestions.length}{tr(" \u4E2A\u95EE\u9898")}</span>}
      {activity.unresolvedSubmission && activity.status !== "needs_verification" && <span className="activity-attention" title={tr("\u6709\u8BF7\u6C42\u7ED3\u679C\u5F85\u6838\u5B9E")}>{tr("\u5F85\u6838\u5B9E")}</span>}
      <div className="activity-compact-actions">
        <button type="button" aria-label={tr("\u67E5\u770B\u4EFB\u52A1\u8BE6\u60C5")} title={tr("\u67E5\u770B\u4EFB\u52A1\u8BE6\u60C5")} onClick={onDetails}><span>{tr("\u67E5\u770B\u4EFB\u52A1\u8BE6\u60C5")}</span><ArrowUpRight size={15}/></button>
        <button type="button" aria-label={toggleLabel} title={toggleLabel} aria-expanded={expanded} aria-controls={bodyId} onClick={() => setExpanded(value => !value)}><span>{expanded ? tr("\u6536\u8D77\u6458\u8981") : tr("\u5C55\u5F00\u6458\u8981")}</span>{expanded ? <ChevronUp size={15}/> : <ChevronDown size={15}/>}</button>
      </div>
    </div>
    <div className="current-activity-body" id={bodyId} hidden={!expanded}>
      <div><strong>{activity.title}</strong>
        {activity.requirement !== activity.title && <p>{activity.requirement}</p>}
        {activity.resolvedIssueCount > 0 && <p>{activity.resolvedIssueCount}{tr(" \u6761\u63D0\u793A\u5DF2\u5904\u7406")}</p>}
        {activity.unresolvedSubmission && <p className="activity-question">{tr("\u6709\u8BF7\u6C42\u7ED3\u679C\u5F85\u6838\u5B9E")}</p>}
        {activity.openQuestions.map(question => <p className="activity-question" key={question.id}>{question.text}</p>)}
        {error && <p className="error" role="alert">{translateSystemText(error)}</p>}
      </div>
      {activity.canStop && <button type="button" disabled={pending} onClick={async () => { setPending(true); setError(""); try {
        await onStop();
    }
    catch (e) {
        setError((e as Error).message);
    }
    finally {
        setPending(false);
    } }}><Square size={12}/>{pending ? tr("\u6B63\u5728\u505C\u6B62\u2026") : tr("\u505C\u6B62\u4EFB\u52A1")}</button>}
    </div>
  </section>;
}
interface Props {
    projectId: string;
    refreshKey: string;
    busy: boolean;
    messages: Message[];
    onRefresh(): Promise<void>;
    onView(assetId: string): void;
    onLocate(nodeId: string, assetId?: string): void;
    onContinue(activity: ActivityDetail, output?: ActivityOutput, questionId?: string): void;
    reviewPending(activityId: string): boolean;
    onReview(activity: ActivityDetail, mode: DeliveryReviewMode): Promise<string>;
    onStop(goalId?: string): Promise<void>;
    onLegacy(): void;
    onModels?():void;
    onUpload?():void;
}
export function TaskActivities(props: Props) {
    useLocale();
    const { projectId, refreshKey } = props;
    const [location, setLocation] = useState(() => activityLocation(window.location.href));
    const [filter, setFilter] = useState("all"), [query, setQuery] = useState(""), [search, setSearch] = useState(""), [cursor, setCursor] = useState<string | undefined>();
    const [list, setList] = useState<ActivitySummary[]>([]), [nextCursor, setNextCursor] = useState<string | undefined>(), [loading, setLoading] = useState(true), [listError, setListError] = useState("");
    const [detail, setDetail] = useState<ActivityDetail>(), [detailError, setDetailError] = useState(""), [detailLoading, setDetailLoading] = useState(false), [reload, setReload] = useState(0);
    const [failedImages, setFailedImages] = useState<Set<string>>(() => new Set()), [stopping, setStopping] = useState(false), [actionError, setActionError] = useState("");
    const [issueFilter, setIssueFilter] = useState<string | null>(null), [diagnosticsOpen, setDiagnosticsOpen] = useState(false), [diagnostics, setDiagnostics] = useState<Awaited<ReturnType<typeof api.activityDiagnostics>>>(), [diagnosticsError, setDiagnosticsError] = useState(""), [diagnosticsLoading, setDiagnosticsLoading] = useState(false), [diagnosticCursor, setDiagnosticCursor] = useState<string | undefined>();
    const listGuard = useRef(createActivityRequestGuard()), detailGuard = useRef(createActivityRequestGuard()), diagnosticGuard = useRef(createActivityRequestGuard());
    const previousDetailId = useRef<string>();
    const [reviewOpen, setReviewOpen] = useState(false), [reviewMode, setReviewMode] = useState<DeliveryReviewMode>('full');
    const reviewPending = Boolean(location.id && props.reviewPending(location.id));
    const actionGuard = useRef(createActivityRequestGuard());
    useEffect(() => { setReviewOpen(false); setActionError(''); return () => actionGuard.current.cancel(); }, [projectId, location.id]);
    useEffect(() => { const pop = () => setLocation(activityLocation(window.location.href)); window.addEventListener("popstate", pop); return () => window.removeEventListener("popstate", pop); }, []);
    function navigate(next: ActivityLocation) { window.history.pushState(null, "", activityUrl(window.location.href, next)); setLocation(next); }
    useEffect(() => {
        const guard = listGuard.current, token = guard.begin();
        setLoading(true);
        setListError("");
        api.activities(projectId, { status: filter, query: search, ...(cursor ? { cursor } : {}) }).then(result => { if (guard.current(token)) {
            setList(result.activities);
            setNextCursor(result.nextCursor);
        } }).catch(e => { if (guard.current(token))
            setListError(e.message); }).finally(() => { if (guard.current(token))
            setLoading(false); });
        return () => guard.cancel();
    }, [projectId, refreshKey, filter, search, cursor, reload]);
    useEffect(() => {
        const guard = detailGuard.current, token = guard.begin();
        setDetailError("");
        if (!location.id) {
            setDetail(undefined);
            setDetailLoading(false);
            return () => guard.cancel();
        }
        if (previousDetailId.current !== location.id) {
            setDetail(undefined);
            setIssueFilter(null);
            setDiagnosticsOpen(false);
            setDiagnostics(undefined);
            setDiagnosticCursor(undefined);
            previousDetailId.current = location.id;
        }
        setDetailLoading(true);
        api.activity(projectId, location.id).then(result => { if (guard.current(token))
            setDetail(result); }).catch(e => { if (guard.current(token))
            setDetailError(e.message); }).finally(() => { if (guard.current(token))
            setDetailLoading(false); });
        return () => guard.cancel();
    }, [projectId, refreshKey, location.id, reload]);
    useEffect(() => {
        const guard = diagnosticGuard.current, token = guard.begin();
        if (!diagnosticsOpen || !location.id)
            return () => guard.cancel();
        setDiagnosticsLoading(true);
        setDiagnosticsError("");
        api.activityDiagnostics(projectId, location.id, diagnosticCursor).then(result => { if (guard.current(token))
            setDiagnostics(result); }).catch(e => { if (guard.current(token))
            setDiagnosticsError(e.message); }).finally(() => { if (guard.current(token))
            setDiagnosticsLoading(false); });
        return () => guard.cancel();
    }, [projectId, location.id, diagnosticsOpen, diagnosticCursor, refreshKey, reload]);
    const refresh = () => { setReload(n => n + 1); void props.onRefresh().catch(() => { }); };
    async function stopCurrent() { setStopping(true); setActionError(""); try {
        await props.onStop(active?.goalId);
        setReload(n => n + 1);
    }
    catch (e) {
        setActionError((e as Error).message);
    }
    finally {
        setStopping(false);
    } }
    async function submitReview() {
        if (!active || reviewPending)
            return;
        const guard = actionGuard.current, token = guard.begin();
        setActionError('');
        try {
            const id = await props.onReview(active, reviewMode);
            if (guard.current(token)) {
                setReviewOpen(false);
                navigate({ id, tab: 'results' });
            }
        }
        catch (e) {
            if (guard.current(token))
                setActionError((e as Error).message);
        }
    }
    const active = detail?.id === location.id ? detail : undefined;
    const selected = location.assetId ? active?.outputs.find(o => o.id === location.assetId && (!location.version || String(o.version) === location.version)) : active?.outputs[0];
    const used = active?.sources.filter(s => selected && s.outputAssetIds.includes(selected.id)) ?? [];
    const otherSources = active?.sources.filter(s => !used.includes(s)) ?? [];
    const responses = props.messages.filter(m => m.role === "assistant" && active?.runs.some(r => r.id === m.runId));
    const pending = active?.issues.filter(i => i.needsUserAction) ?? [];
    const resolved = active?.issues.filter(i => i.state === "resolved") ?? [];
    const unconfirmed = active?.issues.filter(i => i.state === "unconfirmed") ?? [];
    const visibleIssueFilter = issueFilter ?? (active?.pendingIssueCount ? "pending" : resolved.length ? "resolved" : "unconfirmed");
    const visibleIssues = visibleIssueFilter === "pending" ? pending : visibleIssueFilter === "resolved" ? resolved : unconfirmed;
    function sourceCard(source: ActivitySource) {
        return <article className="activity-source" key={source.id ?? source.assetId}>
    {source.mimeType.startsWith("image/") ? <button type="button" className="activity-source-file" onClick={() => props.onView(source.assetId)}>{failedImages.has(source.assetId) ? <FileImage size={24}/> : <img src={source.url} alt={source.filename} loading="lazy" onError={() => setFailedImages(previous => new Set([...previous, source.assetId]))}/>}<span><strong>{source.filename}</strong><small>{versionLabel(source.version)}{failedImages.has(source.assetId) ? tr(" \u00B7 \u539F\u56FE\u5F53\u524D\u4E0D\u53EF\u8BFB") : ""}</small></span></button> : <a className="activity-source-file" href={source.url} download={source.filename}><FileText size={24}/><span><strong>{source.filename}</strong><small>{versionLabel(source.version)}{source.page ? tr(" \u00B7 \u7B2C {value0} \u9875", { value0: source.page }) : ""}{tr(" \u00B7 \u4E0B\u8F7D\u539F\u6587\u4EF6")}</small></span></a>}
    <span className={`source-role ${source.role}`}>{sourceLabels[source.role]}</span><p>{source.evidence}</p>
  </article>;
    }
    function issueCard(issue: ActivityIssue) {
        const message=translateSystemText(issue.message);
        return <article className={`activity-issue ${issue.state}`} key={issue.id}>
    <header><strong>{issue.state === "resolved" ? tr("\u5DF2\u5904\u7406\u7684\u8FC7\u7A0B\u63D0\u793A") : issue.state === "unconfirmed" ? tr("\u5386\u53F2\u8BB0\u5F55\u4FE1\u606F\u4E0D\u8DB3") : tr("\u9700\u8981\u5904\u7406\u7684\u4E8B\u9879")}</strong><span>{formatTime(issue.createdAt)}</span></header>
    <p>{message.length>180?message.slice(0,180)+'…':message}</p>{message.length>180&&<details><summary>{tr('查看完整原因')}</summary><p>{message}</p></details>}<small>{issue.phase === "review" ? tr("\u8FD9\u662F\u5DF2\u6709\u6210\u679C\u7684\u68C0\u67E5\u6216\u4EA4\u4ED8\u8BB0\u5F55\uFF0C\u8BF7\u7ED3\u5408\u5BF9\u5E94\u7248\u672C\u6838\u5BF9\u3002") : issue.submission === "local" ? tr('此步骤在本地处理，未提交外部模型请求。') : issue.submission === "not_sent" ? tr("\u672C\u6B21\u8BB0\u5F55\u53D1\u751F\u5728\u63D0\u4EA4\u4E4B\u524D\u3002") : issue.submission === "sent" ? tr("\u5DF2\u63D0\u4EA4\u8BF7\u6C42\uFF0C\u4FDD\u7559\u5BF9\u5E94\u8BB0\u5F55\u3002") : tr("\u73B0\u6709\u8BC1\u636E\u65E0\u6CD5\u786E\u5B9A\u672C\u6B21\u63D0\u4EA4\u60C5\u51B5\u3002")}</small>
    {issue.resolution && <p className="issue-resolution">{translateSystemText(issue.resolution)}</p>}
    <div className="activity-actions">{issue.nodeId && <button type="button" onClick={() => props.onLocate(issue.nodeId!)}>{tr("\u5B9A\u4F4D\u76F8\u5173\u8282\u70B9")}</button>}<button type="button" onClick={() => setDiagnosticsOpen(true)}>{tr("\u67E5\u770B\u8BCA\u65AD\u8BB0\u5F55")}</button></div>
  </article>;
    }
    return <main className="task-activities" aria-label={tr("\u4EFB\u52A1\u8BB0\u5F55\u4E0E\u8BE6\u60C5")}>
    {!location.id ? <>
      <header className="activity-page-heading"><div><h1>{tr("\u4EFB\u52A1\u8BB0\u5F55")}</h1><p>{tr("\u6309\u672C\u6B21\u7528\u6237\u76EE\u6807\u67E5\u770B\u6210\u679C\u4E0E\u8FC7\u7A0B\uFF0C\u6267\u884C\u6279\u6B21\u5728\u8BE6\u60C5\u4E2D\u5C55\u5F00\u3002")}</p></div><button type="button" disabled={loading} onClick={refresh}><RefreshCw size={15} className={loading ? "spin" : ""}/>{tr("\u5237\u65B0\u8BB0\u5F55")}</button></header>
      <div className="activity-list-toolbar"><div className="activity-filters" aria-label={tr("\u4EFB\u52A1\u7B5B\u9009")}>{[["all", tr("\u5168\u90E8")], ["active", tr("\u8FDB\u884C\u4E2D")], ["attention", tr("\u9700\u4F60\u5904\u7406")], ["succeeded", tr("\u5DF2\u5B8C\u6210")], ["interrupted", tr("\u5DF2\u505C\u6B62")]].map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); setCursor(undefined); }}>{label}</button>)}</div>
        <form onSubmit={e => { e.preventDefault(); setSearch(query); setCursor(undefined); }} className="activity-search"><Search size={15}/><input aria-label={tr("\u641C\u7D22\u4EFB\u52A1\u540D\u79F0\u6216\u8981\u6C42")} placeholder={tr("\u641C\u7D22\u4EFB\u52A1\u540D\u79F0\u6216\u8981\u6C42\u2026")} value={query} onChange={e => setQuery(e.target.value)}/><button type="submit">{tr("\u641C\u7D22")}</button></form></div>
      {listError && <p className="error" role="alert">{translateSystemText(listError)}<button type="button" onClick={refresh}>{tr("\u91CD\u8BD5")}</button></p>}
      {loading && !list.length ? <div className="activity-empty" role="status">{tr("\u6B63\u5728\u8BFB\u53D6\u4EFB\u52A1\u8BB0\u5F55\u2026")}</div> : !list.length ? <div className="activity-empty"><FileText size={30}/><h2>{search || filter !== "all" ? tr("\u6CA1\u6709\u7B26\u5408\u6761\u4EF6\u7684\u4EFB\u52A1") : tr("\u8FD8\u6CA1\u6709\u4EFB\u52A1\u8BB0\u5F55")}</h2><p>{search || filter !== "all" ? tr("\u8C03\u6574\u7B5B\u9009\u6761\u4EF6\u540E\u91CD\u65B0\u67E5\u770B\u3002") : tr("\u53D1\u9001\u5BF9\u8BDD\u6216\u8FD0\u884C\u753B\u5E03\u540E\uFF0C\u53EF\u5728\u8FD9\u91CC\u67E5\u770B\u6210\u679C\u4E0E\u5904\u7406\u7ECF\u8FC7\u3002")}</p></div> : <div className="activity-table" aria-label={tr("\u4EFB\u52A1\u5217\u8868")}>
        <div className="activity-table-head"><span>{tr("\u4EFB\u52A1\u4E0E\u8981\u6C42")}</span><span>{tr("\u5F53\u524D\u72B6\u6001")}</span><span>{tr("\u6210\u679C\u4E0E\u8FDB\u5C55")}</span><span>{tr("\u6700\u8FD1\u66F4\u65B0")}</span></div>
        {list.map(item => <button key={item.id} type="button" className="activity-table-row" aria-label={tr("\u67E5\u770B\u4EFB\u52A1\uFF1A{value0}", { value0: item.title })} onClick={() => navigate({ id: item.id, tab: "results" })}>
          <span className="activity-task-name"><strong>{item.title}</strong><small>{item.legacy ? tr("\u5386\u53F2\u72EC\u7ACB\u6267\u884C \u00B7 ") : ""}{item.requirement}</small></span><span><ActivityStatusBadge status={item.status}/></span><span>{item.outputCount}{tr(" \u9879\u6210\u679C")}<small>{item.pendingIssueCount ? tr("{value0} \u9879\u5F85\u5904\u7406", { value0: item.pendingIssueCount }) : item.resolvedIssueCount ? tr("{value0} \u6761\u63D0\u793A\u5DF2\u5904\u7406", { value0: item.resolvedIssueCount }) : tr("\u53EF\u67E5\u770B\u5904\u7406\u7ECF\u8FC7")}{item.unresolvedSubmission ? tr(" \u00B7 \u7ED3\u679C\u5F85\u6838\u5B9E") : ""}</small></span><span><small>{formatTime(item.updatedAt)}</small><span className="activity-link">{tr("\u67E5\u770B\u8BE6\u60C5 \u2192")}</span></span>
        </button>)}</div>}
      <footer className="activity-list-footer"><button type="button" onClick={props.onLegacy}>{tr("\u67E5\u770B\u5386\u53F2\u6267\u884C\u8BB0\u5F55")}</button><div>{cursor && <button type="button" onClick={() => setCursor(undefined)}>{tr("\u8FD4\u56DE\u7B2C\u4E00\u9875")}</button>}{nextCursor && <button type="button" disabled={loading} onClick={() => setCursor(nextCursor)}>{tr("\u4E0B\u4E00\u9875")}</button>}</div></footer>
    </> : <>
      <button type="button" className="activity-back" onClick={() => navigate({ tab: "results" })}><ArrowLeft size={15}/>{tr("\u8FD4\u56DE\u4EFB\u52A1\u8BB0\u5F55")}</button>
      {detailError && <div className="activity-empty" role="alert"><h2>{tr("\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\u8FD9\u6761\u8BB0\u5F55")}</h2><p>{translateSystemText(detailError)}</p><button type="button" onClick={refresh}>{tr("\u91CD\u65B0\u8BFB\u53D6")}</button></div>}
      {!active && !detailError && <div className="activity-empty" role="status">{tr("\u6B63\u5728\u8BFB\u53D6\u4EFB\u52A1\u8BE6\u60C5\u2026")}</div>}
      {active && <>
        {actionError && <p className="error" role="alert">{translateSystemText(actionError)}</p>}
        <header className="activity-page-heading"><div><h1>{active.title}</h1><p>{active.outputCount}{tr(" \u9879\u6210\u679C \u00B7 \u66F4\u65B0\u4E8E ")}{formatTime(active.updatedAt)}{detailLoading ? tr(" \u00B7 \u6B63\u5728\u66F4\u65B0") : ""}{active.continuedFromGoalId ? tr(" \u00B7 \u7EE7\u7EED\u81EA\u5386\u53F2\u4EFB\u52A1") : ""}</p></div><div className="activity-actions"><ActivityStatusBadge status={active.status}/><button type="button" className="primary" disabled={props.busy || (!active.canContinue && !active.canStop)} title={active.continueBlockedReason ? translateSystemText(active.continueBlockedReason) : undefined} onClick={() => props.onContinue(active, selected)}>{active.canContinue ? tr("\u7EE7\u7EED\u4FEE\u6539") : tr("\u8865\u5145\u8BF4\u660E")}</button>{selected?.nodeId && <button type="button" onClick={() => props.onLocate(selected.nodeId!, selected.assetId)}>{tr("\u5728\u753B\u5E03\u4E2D\u67E5\u770B")}</button>}</div></header>
        {!active.canContinue && !active.canStop && active.continueBlockedReason && <p className="activity-notice">{translateSystemText(active.continueBlockedReason)}{active.blockingActivityId && <button type="button" onClick={() => navigate({ id: active.blockingActivityId, tab: 'results' })}>{tr("\u67E5\u770B\u5F53\u524D\u4EFB\u52A1")}</button>}</p>}
        <RecoveryBanner activity={active} busy={props.busy} details={()=>navigate({...location,tab:'issues'})} refresh={()=>{refresh();void props.onRefresh();}} proceed={()=>props.onContinue(active,selected)} models={props.onModels} upload={props.onUpload}/>
        <details className="activity-requirement"><summary>{tr('你的原始要求')}</summary><small>{tr("\u4F60\u7684\u539F\u59CB\u8981\u6C42")}</small><p>{active.requirement}</p>{active.requirements.length > 1 && <details><summary>{tr("\u67E5\u770B\u8865\u5145\u8981\u6C42\u4E0E\u6765\u6E90")}</summary>{active.requirements.map(r => <p key={r.messageId}>{r.text}</p>)}</details>}</details>
        {active.currentInputsChanged && <p className="activity-notice">{tr("\u8FD9\u662F\u5DF2\u4FDD\u5B58\u7684\u5386\u53F2\u7ED3\u679C\u3002\u5F53\u524D\u753B\u5E03\u8F93\u5165\u5DF2\u6709\u53D8\u5316\uFF0C\u539F\u6709\u7248\u672C\u548C\u68C0\u67E5\u8BB0\u5F55\u4ECD\u7136\u4FDD\u7559\u3002")}</p>}
        {active.notices.map(notice => <p className="activity-notice" key={notice}>{translateSystemText(notice)}</p>)}
        {active.unresolvedSubmission && <p className="activity-warning" role="status">{tr("\u6709\u8BF7\u6C42\u7ED3\u679C\u5C1A\u672A\u6838\u5B9E\u3002\u8BF7\u5148\u68C0\u67E5\u5DF2\u6709\u4EA7\u7269\u4E0E\u8BF7\u6C42\u8BB0\u5F55\uFF0C\u518D\u51B3\u5B9A\u540E\u7EED\u5904\u7406\u3002")}</p>}
        {active.canStop && <div className="activity-actions"><button type="button" disabled={stopping || props.busy} onClick={() => void stopCurrent()}><Square size={12}/>{stopping ? tr("\u6B63\u5728\u505C\u6B62\u2026") : tr("\u505C\u6B62\u672C\u6B21\u4EFB\u52A1")}</button></div>}
        <nav className="activity-detail-tabs" aria-label={tr("\u4EFB\u52A1\u8BE6\u60C5\u5206\u533A")}>{([["results", tr("\u7ED3\u679C\u4E0E\u6765\u6E90")], ["process", tr("\u5904\u7406\u8FC7\u7A0B")], ["issues", tr("\u95EE\u9898\u4E0E\u5904\u7406 {value0} \u5F85\u5904\u7406", { value0: active.pendingIssueCount })]] as const).map(([tab, label]) => <button key={tab} type="button" aria-current={location.tab === tab ? "page" : undefined} onClick={() => navigate({ ...location, tab })}>{label}</button>)}<button type="button" className="activity-diagnostics-link" onClick={() => setDiagnosticsOpen(v => !v)}>{tr("\u8BCA\u65AD\u8BB0\u5F55")}</button></nav>
        {location.tab === "results" && <div className="activity-result-layout"><section className="activity-results"><div className="activity-section-title"><h2>{tr("\u5F53\u524D\u6210\u679C")}</h2><span>{selected ? `${selected.filename} · ${versionLabel(selected.version)}` : ""}</span></div>
          {selected ? <>
            <div className={selected.kind === "text" ? "activity-text-output" : "activity-preview"}>{selected.kind === "text" ? <div><pre>{selected.value}</pre><a href={"data:text/plain;charset=utf-8," + encodeURIComponent(selected.value ?? "")} download={selected.filename + ".txt"}>{tr("\u4E0B\u8F7D\u6587\u672C")}</a></div> : selected.missing || failedImages.has(selected.assetId ?? "") ? <p role="status">{tr("\u8BE5\u7248\u672C\u6587\u4EF6\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u5386\u53F2\u4FE1\u606F\u4ECD\u7136\u4FDD\u7559\u3002")}</p> : selected.mimeType.startsWith("image/") ? <button type="button" onClick={() => selected.assetId && props.onView(selected.assetId)} aria-label={tr("\u67E5\u770B\u6210\u679C\uFF1A{value0}", { value0: selected.filename })}><img src={selected.url} alt={selected.filename} onError={() => setFailedImages(previous => new Set([...previous, selected.assetId!]))}/></button> : <div><FileText size={38}/><p>{selected.filename}</p><a href={selected.url} download={selected.filename}>{tr("\u4E0B\u8F7D\u6587\u4EF6")}</a></div>}</div>
            {selected.nodePrompt && <details className="activity-node-input"><summary>{tr("\u67E5\u770B\u8282\u70B9\u8F93\u5165\u63D0\u793A\u8BCD\uFF08\u6458\u5F55\uFF09")}</summary><p className="activity-small">{tr("\u5BF9\u5E94\u6B64\u9879\u6210\u679C\u7684\u6267\u884C\u8F93\u5165\uFF0C\u654F\u611F\u5185\u5BB9\u5DF2\u9690\u85CF\uFF1B\u670D\u52A1\u5B9E\u9645\u4F7F\u7528\u7684\u9644\u52A0\u53C2\u6570\u9700\u7ED3\u5408\u8BF7\u6C42\u8BB0\u5F55\u6838\u5BF9\u3002")}</p><pre>{selected.nodePrompt}</pre></details>}
            <div className="activity-output-strip" aria-label={tr("\u6210\u679C\u4E0E\u7248\u672C")}>{active.outputs.map(output => <button type="button" key={output.id + String(output.version)} aria-pressed={selected.id === output.id} onClick={() => navigate({ ...location, assetId: output.id, version: String(output.version) })}><FileImage size={18}/><span>{output.filename}<small>{versionLabel(output.version)}{output.missing ? tr(" \u00B7 \u6587\u4EF6\u4E0D\u53EF\u7528") : ""}</small></span></button>)}</div>
            <section className="activity-checks"><h3>{tr("\u5BF9\u672C\u6B21\u8981\u6C42\u7684\u68C0\u67E5")}</h3>{selected.checks.length ? selected.checks.map((check, i) => <div className={`activity-check ${check.verdict}`} key={i}><strong>{check.description}</strong><span>{check.verdict === "passed" ? tr("\u7CFB\u7EDF\u68C0\u67E5\u901A\u8FC7") : check.verdict === "failed" ? tr("\u5F85\u8C03\u6574") : tr("\u672A\u68C0\u67E5")}</span>{check.findings.map((finding, j) => <p key={j}>{finding}</p>)}</div>) : <p>{tr("\u8FD9\u4E2A\u7248\u672C\u6CA1\u6709\u5DF2\u4FDD\u5B58\u7684\u9010\u9879\u68C0\u67E5\u7ED3\u8BBA\u3002")}</p>}<small>{tr("\u81EA\u52A8\u68C0\u67E5\u4ECD\u53EF\u4EBA\u5DE5\u6838\u5BF9\u3002\u82E5\u4E0E\u4F60\u7684\u8981\u6C42\u4E0D\u7B26\uFF0C\u53EF\u4EE5\u5F15\u7528\u5F53\u524D\u6210\u679C\u8865\u5145\u8BF4\u660E\u3002")}</small></section>
          </> : <div className="activity-empty"><FileText size={30}/><h3>{location.assetId ? tr("\u6307\u5B9A\u6210\u679C\u7248\u672C\u5F53\u524D\u4E0D\u53EF\u7528") : tr("\u672C\u6B21\u6CA1\u6709\u5DF2\u4FDD\u5B58\u7684\u6587\u4EF6\u6210\u679C")}</h3><p>{location.assetId ? tr("\u4FDD\u7559\u539F\u5F15\u7528\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u66FF\u6362\u6210\u5176\u4ED6\u7248\u672C\u3002") : tr("\u53EF\u4EE5\u67E5\u770B\u5BF9\u8BDD\u56DE\u590D\u548C\u5B9E\u9645\u5904\u7406\u7ECF\u8FC7\u3002")}</p>{location.assetId && <button type="button" onClick={() => navigate({ id: active.id, tab: "results" })}>{tr("\u67E5\u770B\u672C\u6B21\u5176\u4ED6\u6210\u679C")}</button>}{!location.assetId && responses.map(message => <p className="activity-response" key={message.id}>{message.text}</p>)}</div>}
          {active.review && <section className="activity-review-request"><h3>{tr("\u68C0\u67E5\u5DF2\u6709\u6210\u679C")}</h3><p className="activity-small">{tr("\u6309\u672C\u4EFB\u52A1\u5DF2\u786E\u8BA4\u7684\u8981\u6C42\u68C0\u67E5\u5F53\u524D\u4EA4\u4ED8\u7248\u672C\uFF0C\u53EF\u80FD\u4EA7\u751F\u89C6\u89C9\u6A21\u578B\u68C0\u67E5\u8D39\u7528\u3002")}</p><button type="button" disabled={!active.review.available || props.busy || reviewPending} title={active.review.blockedReason} onClick={() => { setReviewOpen(true); setReviewMode('full'); }}>{tr("\u91CD\u65B0\u68C0\u67E5\u5DF2\u6709\u6210\u679C")}</button>{!active.review.available && <p className="activity-small">{active.review.blockedReason}</p>}
            {reviewOpen && <form aria-label={tr("\u786E\u8BA4\u5DF2\u6709\u6210\u679C\u68C0\u67E5\u8303\u56F4")} onSubmit={e => { e.preventDefault(); void submitReview(); }}><p>{tr("\u8303\u56F4\uFF1A\u672C\u4EFB\u52A1\u5F53\u524D ")}{active.review.outputs.length}{tr(" \u9879\u56FE\u7247\u6210\u679C\uFF0C\u4EE5\u53CA\u68C0\u67E5\u6761\u4EF6\u6240\u9700\u7684\u5173\u8054\u539F\u56FE\u3002")}</p><ul>{active.review.outputs.map(output => <li key={output.assetId}>{output.filename} · {versionLabel(output.version)}</li>)}</ul><label><input type="radio" disabled={reviewPending} name="review-mode" checked={reviewMode === 'full'} onChange={() => { setReviewMode('full'); }}/>{tr("\u91CD\u65B0\u68C0\u67E5\u5168\u90E8\u6761\u4EF6")}</label><label><input type="radio" disabled={reviewPending} name="review-mode" checked={reviewMode === 'missing_only'} onChange={() => { setReviewMode('missing_only'); }}/>{tr("\u53EA\u8865\u67E5\u672A\u68C0\u67E5\u9879")}</label><p className="activity-small">{tr("\u786E\u8BA4\u540E\u624D\u63D0\u4EA4\u68C0\u67E5\u3002\u6B64\u6B21\u4E0D\u4F1A\u751F\u6210\u6216\u4FEE\u6539\u56FE\u7247\uFF1B\u8303\u56F4\u53D8\u5316\u65F6\u9700\u8981\u91CD\u65B0\u9009\u62E9\u3002")}</p><div className="activity-actions"><button type="submit" className="primary" disabled={reviewPending || props.busy}>{reviewPending ? tr("\u6B63\u5728\u63D0\u4EA4\u2026") : tr("\u786E\u8BA4\u5E76\u63D0\u4EA4\u68C0\u67E5")}</button><button type="button" disabled={reviewPending} onClick={() => setReviewOpen(false)}>{tr("\u53D6\u6D88")}</button></div></form>}
          </section>}
        </section><aside className="activity-sources"><h2>{tr("\u6B64\u9879\u6210\u679C\u5B9E\u9645\u7528\u4E86\u4EC0\u4E48")}</h2>{used.length ? <><p className="activity-small">{used.length}{tr(" \u9879\u6709\u6765\u6E90\u5173\u8054\u7684\u5B9E\u9645\u8F93\u5165")}</p>{used.map(sourceCard)}</> : <p className="activity-small">{tr("\u5F53\u524D\u6210\u679C\u5C1A\u65E0\u8DB3\u591F\u8BB0\u5F55\u786E\u8BA4\u5B9E\u9645\u4F7F\u7528\u7684\u7D20\u6750\u3002")}</p>}
          <details className="activity-other-sources"><summary>{tr("\u5176\u4ED6\u4E0A\u4F20\u4E0E\u8BFB\u53D6\u8BB0\u5F55 \u00B7 ")}{otherSources.length}</summary><p className="activity-small">{tr("\u4EE5\u4E0B\u8BB0\u5F55\u4E0D\u4EE3\u8868\u7528\u4E8E\u5F53\u524D\u6210\u679C\u3002")}</p>{otherSources.map(sourceCard)}</details>
          <p className="activity-small">{tr("\u63D0\u4EA4\u4E86\u53C2\u8003\u56FE\u4E0D\u7B49\u4E8E\u50CF\u7D20\u7EA7\u590D\u5236\uFF1B\u8BF7\u7ED3\u5408\u539F\u56FE\u3001\u7ED3\u679C\u548C\u68C0\u67E5\u7ED3\u8BBA\u6838\u5BF9\u3002")}</p>
        </aside></div>}
        {location.tab === "process" && <section className="activity-process"><div><h2>{tr("\u5B9E\u9645\u5904\u7406\u7ECF\u8FC7")}</h2><p className="activity-small">{tr("\u9636\u6BB5\u6765\u81EA\u672C\u6B21\u8BA1\u5212\u53CA\u771F\u5B9E\u6267\u884C\u8BB0\u5F55\uFF1B\u5176\u4ED6\u4EFB\u52A1\u53EF\u4EE5\u6709\u4E0D\u540C\u6B65\u9AA4\u3002")}</p>{active.stages.map((stage, index) => <article className="activity-stage" key={stage.id}><span className="activity-stage-number">{index + 1}</span><div><h3>{activityStageTitle(stage,active.legacy)}</h3><p>{stageLabels[stage.status] ?? stage.status}</p>{stage.reason && <p>{translateSystemText(stage.reason)}</p>}<details className="activity-stage-attempts"><summary>{tr("\u67E5\u770B\u6B64\u9636\u6BB5\u8F93\u5165\u3001\u914D\u7F6E\u4E0E\u8F93\u51FA \u00B7 ")}{stage.attempts.length}{tr(" \u6B21\u8282\u70B9\u5C1D\u8BD5")}</summary>{stage.attempts.map(attempt => <article key={attempt.id}><strong>{attempt.nodeType} · {stageLabels[attempt.status] ?? attempt.status}</strong><p>{tr("\u8FD0\u884C\u6807\u8BC6\uFF1A")}{attempt.runId} · {formatTime(attempt.startedAt)}</p><details><summary>{tr("\u5B9E\u9645\u8F93\u5165\uFF08\u8131\u654F\u6458\u5F55\uFF09")}</summary><pre>{attempt.inputs}</pre></details><details><summary>{tr("\u76F8\u5173\u914D\u7F6E\uFF08\u8131\u654F\u6458\u5F55\uFF09")}</summary><pre>{attempt.config}</pre></details><details><summary>{tr("\u5B9E\u9645\u8F93\u51FA\uFF08\u8131\u654F\u6458\u5F55\uFF09")}</summary><pre>{attempt.outputs}</pre></details></article>)}</details><div className="activity-actions">{stage.nodeIds.map(nodeId => <button key={nodeId} type="button" onClick={() => props.onLocate(nodeId)}>{tr("\u5B9A\u4F4D\u76F8\u5173\u8282\u70B9")}</button>)}</div></div></article>)}</div>
          <aside className="activity-process-aside"><h2>{tr("\u5173\u8054\u6267\u884C\u6279\u6B21")}</h2><p className="activity-small">{tr("\u4E00\u6B21\u4EFB\u52A1\u53EF\u80FD\u5305\u542B\u5BF9\u8BDD\u3001\u6267\u884C\u548C\u7ED3\u679C\u8DDF\u8FDB\u3002")}</p>{active.runs.map(run => <details key={run.id}><summary>{runLabels[run.operation] ?? tr("\u5904\u7406\u6B65\u9AA4")} · {stageLabels[run.status] ?? run.status}</summary><p>{formatTime(run.createdAt)} — {formatTime(run.updatedAt)}</p>{run.error && <p>{translateSystemText(run.error)}</p>}<button type="button" onClick={() => setDiagnosticsOpen(true)}>{tr("\u67E5\u770B\u8BCA\u65AD\u8BB0\u5F55")}</button></details>)}</aside>
        </section>}
        {location.tab === "issues" && <section className="activity-issues"><div className={!active.pendingIssueCount ? "activity-ok" : "activity-warning"}><strong>{active.pendingIssueCount ? tr("{value0} \u9879\u9700\u8981\u5904\u7406\u7684\u4E8B\u9879", { value0: active.pendingIssueCount }) : tr("\u5F53\u524D\u6CA1\u6709\u9700\u8981\u4F60\u5904\u7406\u7684\u95EE\u9898")}</strong><p>{resolved.length ? tr("{value0} \u6761\u8FC7\u7A0B\u63D0\u793A\u5DF2\u5904\u7406\uFF0C\u539F\u8BB0\u5F55\u4ECD\u53EF\u67E5\u770B\u3002", { value0: resolved.length }) : tr("\u5DF2\u4FDD\u5B58\u7684\u7ED3\u679C\u4E0E\u5904\u7406\u8BB0\u5F55\u4F1A\u4FDD\u7559\u3002")}</p></div>
          {active.openQuestions.map(question => <div className="activity-question-card" key={question.id}><h3>{question.text}</h3><button type="button" onClick={() => props.onContinue(active, selected, question.id)}>{tr("\u56DE\u5230\u5BF9\u8BDD\u8865\u5145")}</button></div>)}
          <div className="activity-filters" aria-label={tr("\u95EE\u9898\u7B5B\u9009")}>{[["pending", tr("\u5F85\u5904\u7406 {value0}", { value0: active.pendingIssueCount })], ["resolved", tr("\u5DF2\u5904\u7406 {value0}", { value0: resolved.length })], ["unconfirmed", tr("\u5386\u53F2\u4FE1\u606F\u4E0D\u8DB3 {value0}", { value0: unconfirmed.length })]].map(([value, label]) => <button key={value} type="button" aria-pressed={visibleIssueFilter === value} onClick={() => setIssueFilter(value)}>{label}</button>)}</div>
          {visibleIssues.length ? visibleIssues.map(issueCard) : <p className="activity-small">{visibleIssueFilter === "pending" && active.openQuestions.length ? tr("\u5F85\u8865\u5145\u95EE\u9898\u89C1\u4E0A\u65B9\u3002") : tr("\u8FD9\u4E2A\u5206\u7C7B\u4E2D\u6CA1\u6709\u8BB0\u5F55\u3002")}</p>}
        </section>}
        {diagnosticsOpen && <section className="activity-diagnostics" aria-label={tr("\u8BCA\u65AD\u8BB0\u5F55")}><div className="activity-section-title"><h2>{tr("\u8BCA\u65AD\u8BB0\u5F55")}</h2><button type="button" onClick={() => setDiagnosticsOpen(false)}>{tr("\u6536\u8D77")}</button></div><p className="activity-small">{tr("\u7528\u4E8E\u6392\u67E5\u5177\u4F53\u8BF7\u6C42\uFF1B\u4E0D\u4F1A\u81EA\u52A8\u91CD\u8BD5\u6216\u91CD\u65B0\u751F\u6210\u3002")}</p>{diagnosticsLoading && <p role="status">{tr("\u6B63\u5728\u8BFB\u53D6\u2026")}</p>}{diagnosticsError && <p className="error" role="alert">{translateSystemText(diagnosticsError)}</p>}{diagnostics?.items.map(entry => <article key={entry.id}><strong>{entry.type}</strong><time>{formatTime(entry.createdAt)}</time><p>{translateSystemText(entry.message)}</p>{entry.runId && <small>{tr("\u8FD0\u884C\u6807\u8BC6\uFF1A")}{entry.runId}</small>}</article>)}{diagnostics?.nextCursor && <button type="button" disabled={diagnosticsLoading} onClick={() => setDiagnosticCursor(diagnostics.nextCursor)}>{tr("\u4E0B\u4E00\u9875\u8BCA\u65AD")}</button>}</section>}
      </>}
    </>}
  </main>;
}
