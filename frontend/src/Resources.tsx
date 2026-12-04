import {t as tr,getLocale,translateSystemText} from './i18n';
import {useLocale} from './i18n-react';
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BookOpen, FileText, Workflow as WorkflowIcon } from "lucide-react";
import { api } from "./api";
import { Modal } from "./dialogs";
import type { VersionedSkill } from "./agent-collaboration";
import type { NodeDefinition, Workflow } from "./generated/contracts";
import { promptTargets, type PromptResource, type PromptResourceList, type PromptResourceSummary } from "./prompt-resources";
import "./resources.css";
interface ResourceProps {
    close(): void;
    useWorkflow(graph: Workflow): Promise<void>;
    skill(id: string, name: string): void;
    graph?: Workflow;
    definitions: NodeDefinition[];
    addPrompt(resource: PromptResource, content: string, targetId: string): Promise<void>;
    citePrompt(resource: PromptResourceSummary): void;
}
export function Resources(props: ResourceProps) {
    useLocale();
    const [tab, setTab] = useState<"prompts" | "skills" | "workflows">("prompts");
    const activeTab = useRef(tab);
    const open = useRef(true);
    useLayoutEffect(() => {
        open.current = true;
        return () => { open.current = false; };
    }, []);
    function selectTab(next: typeof tab) {
        activeTab.current = next;
        setTab(next);
    }
    function close() {
        if (!open.current)
            return;
        open.current = false;
        props.close();
    }
    const tabs = [
        { id: "prompts" as const, label: tr("\u63D0\u793A\u8BCD"), icon: <FileText size={16}/> },
        { id: "skills" as const, label: "Skill", icon: <BookOpen size={16}/> },
        { id: "workflows" as const, label: tr("\u5DE5\u4F5C\u6D41"), icon: <WorkflowIcon size={16}/> },
    ];
    return <Modal title={tr("\u8D44\u6E90\u5E93")} close={close} wide>
    <div className="resources-shell">
      {!props.graph && <p className="resource-scope-note">{tr("\u8D44\u6E90\u53EF\u5728\u8FD9\u91CC\u6D4F\u89C8\u3002\u6253\u5F00\u6216\u65B0\u5EFA\u9879\u76EE\u540E\uFF0C\u5373\u53EF\u5F15\u7528\u5230\u5BF9\u8BDD\u6216\u52A0\u5165\u753B\u5E03\u3002")}</p>}
      <div className="resources-tabs" role="tablist" aria-label={tr("\u8D44\u6E90\u7C7B\u578B")}>
        {tabs.map(item => <button key={item.id} id={`resource-tab-${item.id}`} role="tab" aria-selected={tab === item.id} aria-controls={`resource-panel-${item.id}`} tabIndex={tab === item.id ? 0 : -1} onClick={() => selectTab(item.id)} onKeyDown={event => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
                    return;
                event.preventDefault();
                const index = tabs.findIndex(item => item.id === tab);
                const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                selectTab(tabs[next].id);
                document.getElementById(`resource-tab-${tabs[next].id}`)?.focus();
            }}>{item.icon}{item.label}</button>)}
      </div>
      <section id="resource-panel-prompts" role="tabpanel" aria-labelledby="resource-tab-prompts" hidden={tab !== "prompts"}>
        <PromptLibrary active={tab === "prompts"} {...props} close={() => { if (activeTab.current === "prompts")
        close(); }}/>
      </section>
      <section id="resource-panel-skills" role="tabpanel" aria-labelledby="resource-tab-skills" hidden={tab !== "skills"}>
        <SkillLibrary active={tab === "skills"} canUse={!!props.graph} choose={(id, name) => {
            if (!open.current || activeTab.current !== "skills")
                return;
            props.skill(id, name);
            close();
        }}/>
      </section>
      <section id="resource-panel-workflows" role="tabpanel" aria-labelledby="resource-tab-workflows" hidden={tab !== "workflows"}>
        <WorkflowLibrary active={tab === "workflows"} canUse={!!props.graph} choose={async (graph) => {
            await props.useWorkflow(graph);
            if (activeTab.current === "workflows")
                close();
        }}/>
      </section>
    </div>
  </Modal>;
}
function PromptLibrary({ active, graph, definitions, addPrompt, citePrompt, close }: ResourceProps & {
    active: boolean;
}) {
    useLocale();
    const [query, setQuery] = useState("");
    const [category, setCategory] = useState("");
    const [listing, setListing] = useState<PromptResourceList>({ items: [], total: 0, categories: [] });
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    const [selection, setSelection] = useState<PromptResourceSummary | null>(null);
    const [drafts, setDrafts] = useState<Record<string, {
        resource: PromptResource;
        content: string;
    }>>({});
    const [detailError, setDetailError] = useState("");
    const [detailRetry, setDetailRetry] = useState(0);
    const [targetId, setTargetId] = useState("");
    const [adding, setAdding] = useState(false);
    const [actionError, setActionError] = useState<{
        prompt: PromptResourceSummary;
        message: string;
    } | null>(null);
    const [preservedCopyKey, setPreservedCopyKey] = useState("");
    const selectedPromptKey = useRef("");
    const actionAlert = useRef<HTMLParagraphElement>(null);
    const draftEditor = useRef<HTMLTextAreaElement>(null);
    const draft = selection ? drafts[selection.key] : undefined;
    const targets = graph ? promptTargets(graph, definitions) : [];
    useEffect(() => {
        if (!active)
            return;
        let current = true;
        setLoading(true);
        setError("");
        const timer = setTimeout(() => {
            void api.prompts(query.trim(), category).then(result => {
                if (current)
                    setListing(result);
            }).catch((e: Error) => { if (current)
                setError(e.message); })
                .finally(() => { if (current)
                setLoading(false); });
        }, 200);
        return () => { current = false; clearTimeout(timer); };
    }, [active, query, category, retry]);
    useEffect(() => {
        setDetailError("");
        if (!selection || drafts[selection.key])
            return;
        let current = true;
        void api.promptResource(selection.key).then(resource => {
            if (current)
                setDrafts(previous => ({ ...previous, [resource.key]: { resource, content: resource.content } }));
        }).catch((e: Error) => { if (current)
            setDetailError(e.message); });
        return () => { current = false; };
    }, [selection?.key, detailRetry]);
    useEffect(() => {
        if (active && actionError && actionError.prompt.key === selectedPromptKey.current)
            actionAlert.current?.focus();
    }, [active, actionError]);
    return <div className="prompt-library">
    <p className="resource-intro">{tr("\u6309\u529F\u80FD\u9009\u62E9\u63D0\u793A\u8BCD\uFF0C\u6253\u5F00\u540E\u53EF\u7F16\u8F91\u5F53\u524D\u4EFB\u52A1\u526F\u672C\u3002\u6BCF\u4E2A\u539F\u59CB\u6761\u76EE\u5747\u4FDD\u7559\u3002")}</p>
    <div className="prompt-filters">
      <label>{tr("\u540D\u79F0\u6216\u529F\u80FD")}<input aria-label={tr("\u641C\u7D22\u63D0\u793A\u8BCD")} placeholder={tr("\u5982\uFF1A\u6269\u56FE\u3001\u79FB\u9664\u3001\u4EA7\u54C1\u5149\u5F71")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      <label>{tr("\u529F\u80FD\u5206\u7C7B")}<select aria-label={tr("\u63D0\u793A\u8BCD\u529F\u80FD\u5206\u7C7B")} value={category} onChange={event => setCategory(event.target.value)}>
        <option value="">{tr("\u5168\u90E8\u5206\u7C7B")}</option>
        {listing.categories.map(item => <option key={item.name} value={item.name}>{item.name}（{item.count}）</option>)}
      </select></label>
    </div>
    {error && <p className="error" role="alert">{error}<button onClick={() => setRetry(value => value + 1)}>{tr("\u91CD\u8BD5\u63D0\u793A\u8BCD\u5217\u8868")}</button></p>}
    {actionError && <p ref={actionAlert} className="error" role="alert" tabIndex={-1}>{tr("\u63D0\u793A\u8BCD\u300C")}{actionError.prompt.name}{tr("\u300D\uFF08\u539F\u59CB\u6761\u76EE #")}{actionError.prompt.sourceOrder}{tr("\uFF09\u52A0\u5165\u753B\u5E03\u65F6\u9047\u5230\u95EE\u9898\u3002")}{actionError.message}
    </p>}
    <div className="prompt-columns">
      <div className="prompt-index" aria-busy={loading}>
        <p className="resource-count" role="status">{loading ? tr("\u6B63\u5728\u67E5\u627E\u63D0\u793A\u8BCD\u2026") : tr("{value0} \u6761\u63D0\u793A\u8BCD", { value0: listing.total })}</p>
        {!loading && !error && !listing.items.length && <p className="subtle">{tr("\u6CA1\u6709\u5339\u914D\u7684\u63D0\u793A\u8BCD\uFF0C\u8BF7\u8C03\u6574\u540D\u79F0\u6216\u529F\u80FD\u5206\u7C7B\u3002")}</p>}
        {listing.items.map(item => <article className={`prompt-index-item${selection?.key === item.key ? " selected" : ""}`} key={item.key}>
          <button className="prompt-open" aria-pressed={selection?.key === item.key} onClick={() => {
                selectedPromptKey.current = item.key;
                setSelection(item);
            }}>
            <span><strong>{item.name}</strong><small>#{item.sourceOrder}</small></span>
            <span className="prompt-category">{item.category}</span>
            {!!item.tags.length && <span className="prompt-tags">{item.tags.join(" · ")}</span>}
          </button>
          <button className="prompt-cite" disabled={!graph} onClick={() => { citePrompt(item); close(); }}>{tr("\u5F15\u7528\u5230\u5BF9\u8BDD")}</button>
        </article>)}
      </div>
      <div className="prompt-detail">
        {!selection ? <div className="resource-empty"><FileText size={32}/><strong>{tr("\u9009\u62E9\u4E00\u6761\u63D0\u793A\u8BCD")}</strong><p>{tr("\u5217\u8868\u63D0\u4F9B\u540D\u79F0\u4E0E\u529F\u80FD\u3002\u9009\u4E2D\u540E\u8BFB\u53D6\u5B8C\u6574\u6B63\u6587\uFF0C\u4E5F\u53EF\u76F4\u63A5\u628A\u8D44\u6E90\u7D22\u5F15\u5F15\u7528\u5230\u5BF9\u8BDD\u3002")}</p></div> : <>
          <header className="prompt-detail-header"><h3>{selection.name}</h3><span className="subtle">{tr("\u539F\u59CB\u6761\u76EE #")}{selection.sourceOrder}</span></header>
          {detailError ? <p className="error" role="alert">{detailError}<button onClick={() => setDetailRetry(value => value + 1)}>{tr("\u91CD\u8BD5\u8BFB\u53D6\u6B63\u6587")}</button></p>
                : !draft ? <p role="status">{tr("\u6B63\u5728\u8BFB\u53D6\u8FD9\u6761\u63D0\u793A\u8BCD\u2026")}</p> : <>
              {preservedCopyKey === selection.key && <p className="subtle" role="status">{tr("\u63D0\u4EA4\u65F6\u7684\u6B63\u6587\u5DF2\u52A0\u5165\u753B\u5E03\u3002\u540E\u7EED\u4FEE\u6539\u4ECD\u4FDD\u7559\u5728\u5F53\u524D\u4EFB\u52A1\u526F\u672C\u4E2D\u3002")}</p>}
              <label>{tr("\u5F53\u524D\u4EFB\u52A1\u6B63\u6587")}<textarea ref={draftEditor} aria-label={tr("\u5F53\u524D\u4EFB\u52A1\u63D0\u793A\u8BCD\u6B63\u6587")} rows={15} value={draft.content} onChange={event => setDrafts(previous => ({ ...previous, [selection.key]: { ...draft, content: event.target.value } }))}/></label>
              <div className="prompt-copy-note"><span>{tr("\u4FEE\u6539\u53EA\u7528\u4E8E\u52A0\u5165\u5F53\u524D\u4EFB\u52A1\uFF0C\u5171\u4EAB\u539F\u6587\u4E0D\u53D8\u3002")}</span>
                {draft.content !== draft.resource.content && <button onClick={() => setDrafts(previous => ({ ...previous, [selection.key]: { ...draft, content: draft.resource.content } }))}>{tr("\u6062\u590D\u539F\u6587")}</button>}
              </div>
              <label>{tr("\u8FDE\u63A5\u5230\u63D0\u793A\u8BCD\u8F93\u5165\uFF08\u53EF\u9009\uFF09")}<select aria-label={tr("\u63D0\u793A\u8BCD\u8FDE\u63A5\u76EE\u6807")} value={targetId} onChange={event => setTargetId(event.target.value)}>
                <option value="">{tr("\u53EA\u521B\u5EFA\u6587\u672C\u6A21\u677F\u8282\u70B9")}</option>
                {targets.map(node => <option key={node.id} value={node.id}>{node.data.label} · {node.type} · {node.id.slice(0, 8)}</option>)}
              </select></label>
              <p className="subtle">{tr("\u4FDD\u5B58\u4E3A\u53EF\u7F16\u8F91\u7684\u6587\u672C\u6A21\u677F\uFF1B\u9009\u62E9\u76EE\u6807\u540E\u8FDE\u63A5\u5230\u5176\u63D0\u793A\u8BCD\u8F93\u5165\u3002\u52A0\u5165\u753B\u5E03\u540E\u53EF\u68C0\u67E5\u5E76\u6267\u884C\u3002")}</p>
              {draft.resource.source && <small className="prompt-source">{tr("\u6765\u6E90\uFF1A")}{draft.resource.source} · key: {draft.resource.key}</small>}
              <div className="prompt-actions">
                <button disabled={adding || !graph} onClick={() => { citePrompt(draft.resource); close(); }}>{tr("\u5F15\u7528\u5230\u5BF9\u8BDD\uFF08\u8D44\u6E90\u7D22\u5F15\uFF09")}</button>
                <button className="primary" disabled={adding || !draft.content.trim() || !graph || graph.schemaVersion !== 2} onClick={() => {
                        const prompt = selection;
                        const submittedText = draftEditor.current?.value;
                        setAdding(true);
                        setActionError(null);
                        setPreservedCopyKey("");
                        void addPrompt(draft.resource, draft.content, targetId).then(() => {
                            const editor = draftEditor.current;
                            if (selectedPromptKey.current !== prompt.key || !editor)
                                return;
                            if (editor.value === submittedText)
                                close();
                            else
                                setPreservedCopyKey(prompt.key);
                        }).catch((e: Error) => setActionError({ prompt, message: e.message })).finally(() => setAdding(false));
                    }}>{adding ? tr("\u6B63\u5728\u52A0\u5165\u2026") : tr("\u52A0\u5165\u753B\u5E03")}</button>
              </div>
              {(!graph || graph.schemaVersion !== 2) && <p className="subtle">{tr("\u65B0\u5EFA\u901A\u7528\u5DE5\u4F5C\u6D41\u4EFB\u52A1\u540E\uFF0C\u5373\u53EF\u52A0\u5165\u753B\u5E03\u3002")}</p>}
            </>}
        </>}
      </div>
    </div>
  </div>;
}
type ListedSkill = Awaited<ReturnType<typeof api.skills>>["skills"][number] & Partial<Pick<VersionedSkill, "version" | "enabled">>;
function SkillLibrary({ active, choose, canUse }: {
    active: boolean;
    canUse: boolean;
    choose(id: string, name: string): void;
}) {
    useLocale();
    const [items, setItems] = useState<ListedSkill[]>([]);
    const [detailId, setDetailId] = useState("");
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);
    const [retry, setRetry] = useState(0);
    const [checking, setChecking] = useState("");
    const [citationError, setCitationError] = useState("");
    const citationRequest = useRef<symbol | null>(null);
    const citationAlert = useRef<HTMLParagraphElement>(null);
    const detail = items.find(item => item.id === detailId);
    function updateItems(updated: ListedSkill[]) {
        setItems(updated);
        setDetailId(id => updated.some(item => item.id === id) ? id : "");
    }
    useEffect(() => {
        if (!active)
            return;
        let current = true;
        setLoading(true);
        setError("");
        setChecking("");
        setCitationError("");
        void api.skills().then(value => { if (current)
            updateItems(value.skills); })
            .catch((e: Error) => { if (current)
            setError(e.message); }).finally(() => { if (current)
            setLoading(false); });
        return () => { current = false; citationRequest.current = null; };
    }, [active, retry]);
    useEffect(() => { if (citationError)
        citationAlert.current?.focus(); }, [citationError]);
    async function cite(item: ListedSkill) {
        if (!canUse || item.enabled === false || citationRequest.current)
            return;
        const request = Symbol();
        citationRequest.current = request;
        setChecking(item.id);
        setCitationError("");
        try {
            const updated: ListedSkill[] = (await api.skills()).skills;
            if (citationRequest.current !== request)
                return;
            const latest = updated.find(entry => entry.id === item.id);
            updateItems(updated);
            if (!latest || latest.enabled === false || !item.version || latest.version !== item.version) {
                setCitationError(!latest ? tr("\u6B64 Skill \u5DF2\u5220\u9664\uFF0C\u8D44\u6E90\u5217\u8868\u5DF2\u66F4\u65B0\u3002") : latest.enabled === false ? tr("\u6B64 Skill \u5DF2\u505C\u7528\uFF0C\u65E0\u6CD5\u5F15\u7528\u5230\u5BF9\u8BDD\u3002") : tr("\u6B64 Skill \u7684\u7248\u672C\u5DF2\u53D8\u5316\uFF0C\u8BF7\u6838\u5BF9\u8D44\u6E90\u5217\u8868\u540E\u91CD\u65B0\u5F15\u7528\u3002"));
                return;
            }
            choose(latest.id, latest.name);
        }
        catch (e) {
            if (citationRequest.current === request)
                setCitationError(tr("\u672A\u80FD\u6838\u5BF9 Skill\uFF0C\u8BF7\u91CD\u8BD5\u3002{value0}", { value0: (e as Error).message }));
        }
        finally {
            if (citationRequest.current === request) {
                citationRequest.current = null;
                setChecking("");
            }
        }
    }
    return <div className="resource-existing-panel">
    <p className="resource-intro">{tr("\u53EF\u590D\u7528\u7684\u65B9\u6CD5\u4E0E\u5DE5\u5177\u8BF4\u660E\u3002")}</p>
    {loading && <p role="status">{tr("\u6B63\u5728\u52A0\u8F7D Skill\u2026")}</p>}
    {error && <p className="error" role="alert">{error}<button onClick={() => setRetry(value => value + 1)}>{tr("\u91CD\u8BD5 Skill")}</button></p>}
    {citationError && <p ref={citationAlert} className="error" role="alert" tabIndex={-1}>{translateSystemText(citationError)}</p>}
    {items.map(item => <article className="resource-row skill-resource-row" key={item.id}>
      <div><strong>{item.name}</strong>{item.enabled === false && <small>{tr("\u5DF2\u505C\u7528")}</small>}<p>{item.description}</p></div>
      <button onClick={() => setDetailId(item.id)}>{tr("\u67E5\u770B\u8BF4\u660E")}</button>
      {item.enabled !== false && <button disabled={!canUse || loading || !!checking} onClick={() => void cite(item)}>
        {checking === item.id ? tr("\u6B63\u5728\u6838\u5BF9\u2026") : tr("\u5F15\u7528\u5230\u5BF9\u8BDD")}
      </button>}
    </article>)}
    {!loading && !error && !items.length && <p className="subtle">{tr("\u6682\u65E0 Skill\uFF0C\u53EF\u5728 Agent \u8BBE\u7F6E\u4E2D\u6DFB\u52A0\u3002")}</p>}
    {detail && <pre className="skill-content">{detail.content}</pre>}
  </div>;
}
function WorkflowLibrary({ active, choose, canUse }: {
    active: boolean;
    canUse: boolean;
    choose(graph: Workflow): Promise<void>;
}) {
    useLocale();
    const [items, setItems] = useState<Awaited<ReturnType<typeof api.workflows>>["workflows"]>([]);
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);
    const [pending, setPending] = useState("");
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        if (!active)
            return;
        let current = true;
        setLoading(true);
        setError("");
        void api.workflows().then(value => { if (current)
            setItems(value.workflows); })
            .catch((e: Error) => { if (current)
            setError(e.message); }).finally(() => { if (current)
            setLoading(false); });
        return () => { current = false; };
    }, [active, retry]);
    return <div className="resource-existing-panel">
    <p className="resource-intro">{tr("\u4FDD\u5B58\u597D\u7684\u5DE5\u4F5C\u6D41\u53EF\u4EE5\u52A0\u8F7D\u5230\u5F53\u524D\u4EFB\u52A1\u5E76\u7EE7\u7EED\u8C03\u6574\u3002")}</p>
    {loading && <p role="status">{tr("\u6B63\u5728\u52A0\u8F7D\u5DE5\u4F5C\u6D41\u2026")}</p>}
    {error && <p className="error" role="alert">{error}<button onClick={() => setRetry(value => value + 1)}>{tr("\u91CD\u8BD5\u5DE5\u4F5C\u6D41")}</button></p>}
    {items.map(item => <article className="resource-row" key={item.id}><strong>{item.name}</strong>
      <button disabled={!!pending || !canUse} onClick={() => {
                setPending(item.id);
                setError("");
                void choose(item.graph).catch((e: Error) => setError(e.message)).finally(() => setPending(""));
            }}>{pending === item.id ? tr("\u6B63\u5728\u52A0\u8F7D\u2026") : tr("\u52A0\u8F7D\u5230\u5F53\u524D\u4EFB\u52A1")}</button></article>)}
    {!loading && !error && !items.length && <p className="subtle">{tr("\u6574\u7406\u597D\u7684\u5DE5\u4F5C\u6D41\u53EF\u4EE5\u4FDD\u5B58\u5230\u8FD9\u91CC\uFF0C\u540E\u7EED\u4EFB\u52A1\u76F4\u63A5\u52A0\u8F7D\u5E76\u5FAE\u8C03\u3002")}</p>}
  </div>;
}
