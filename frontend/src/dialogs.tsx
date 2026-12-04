import {t as tr,getLocale,translateSystemText} from './i18n';
import {useLocale,LanguageSwitcher} from './i18n-react';
import { useEffect, useRef, useState } from "react";
import type { Asset, CanvasImageView, WorkflowNode, Workflow, GraphOperation, NodeDefinition, NodeRun, Run, } from "./generated/contracts";
import { X, Download, Crop, MessageSquare, Check, History, SlidersHorizontal, Sparkles } from "lucide-react";
import { api, fileUrl } from "./api";
import { nodeLabels } from "./FlowCanvas";
import { nodeFieldChanges } from "./graph";
import { GenericFields } from "./NodeFields";
import { NodeRuns } from "./NodeRuns";
import { nodeExecution } from "./node-execution";
import { nodeValidationErrors } from "./node-validation";
import { promptSources } from "./run-prompt";
import type { SourcePorts } from "./node-bindings";
export function Modal({ title, children, close, onEscape, wide = false, className = "", }: {
    title: string;
    children: React.ReactNode;
    close(): void;
    onEscape?():void;
    wide?: boolean;
    className?: string;
}) {
    useLocale();
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        ref.current?.showModal();
    }, []);
    return (<dialog ref={ref} className={`modal ${wide ? "wide" : ""} ${className}`} aria-label={title} onKeyDown={event=>{
        if(onEscape&&event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();if(!event.repeat)onEscape();}
    }} onCancel={event => { event.preventDefault(); (onEscape??close)(); }}>
      <header>
        <strong>{title}</strong>
        <LanguageSwitcher/>
        <button onClick={close} aria-label={tr("\u5173\u95ED")}>
          <X size={18}/>
        </button>
      </header>
      {children}
    </dialog>);
}
export function CreateTask({ close, created, }: {
    close(): void;
    created(id: string): void;
}) {
    useLocale();
    const [requirement, setRequirement] = useState("");
    const [title, setTitle] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    return (<Modal title={tr("\u65B0\u5EFA\u9879\u76EE")} close={close}>
      <form onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
                const task = await api.create({
                    title: title.trim(),
                    requirement: requirement.trim() || tr("\u5728\u753B\u5E03\u4E2D\u7EC4\u7EC7\u7D20\u6750\u4E0E\u751F\u6210\u6D41\u7A0B"),
                });
                created(task.id);
            }
            catch (e) {
                setError((e as Error).message);
            }
            finally {
                setBusy(false);
            }
        }}>
        <label>{tr("\u9879\u76EE\u540D\u79F0")}<input autoFocus required maxLength={120} value={title} onChange={event => setTitle(event.target.value)} placeholder={tr("\u4F8B\u5982\uFF1A\u4EA7\u54C1\u8BF4\u660E\u914D\u56FE")}/>
        </label>
        <label>{tr("\u8FD9\u6B21\u60F3\u5236\u4F5C\u4EC0\u4E48\uFF1F")}<textarea value={requirement} onChange={(e) => setRequirement(e.target.value)} placeholder={tr("\u9009\u586B\u3002\u63CF\u8FF0\u76EE\u6807\u3001\u7528\u9014\u6216\u8F93\u51FA\u8981\u6C42\uFF0C\u4E5F\u53EF\u4EE5\u521B\u5EFA\u540E\u4E0A\u4F20\u7D20\u6750\u5E76\u7EE7\u7EED\u5BF9\u8BDD\u3002")} rows={4}/>
        </label>
        <p className="subtle">{tr("\u8282\u70B9\u53EF\u4EE5\u81EA\u7531\u7EC4\u5408\uFF0C\u6570\u91CF\u548C\u8F93\u51FA\u5F62\u5F0F\u5728\u5404\u8282\u70B9\u4E2D\u8BBE\u7F6E\u3002\u652F\u6301\u4E0A\u4F20\u6587\u6863\u3001\u56FE\u7247\u6216\u76F4\u63A5\u8F93\u5165\u6587\u672C\u3002")}</p>
        {error && (<p role="alert" className="error">
            {error}
          </p>)}
        <footer>
          <button type="button" onClick={close}>{tr("\u53D6\u6D88")}</button>
          <button className="primary" disabled={busy}>
            {busy ? tr("\u6B63\u5728\u521B\u5EFA\u2026") : tr("\u521B\u5EFA\u9879\u76EE")}
          </button>
        </footer>
      </form>
    </Modal>);
}
function LegacyNodeSettings({ node, assets, save, close, run, remove, }: {
    node: WorkflowNode;
    assets: Asset[];
    save(data: Record<string, unknown>, sourcePorts?: SourcePorts): Promise<void>;
    close(): void;
    run(): Promise<void>;
    remove(): Promise<void>;
}) {
    useLocale();
    const [label, setLabel] = useState(node.data.label);
    const [prompt, setPrompt] = useState(String(node.data.prompt ?? ""));
    const [feedback, setFeedback] = useState(String(node.data.feedback ?? ""));
    const [strategy, setStrategy] = useState(String(node.data.strategy ?? "edit"));
    const [sources, setSources] = useState<string[]>(node.data.sourceIds ?? []);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [approved, setApproved] = useState(node.data.approved === true);
    const images = assets.filter((a) => a.mimeType.startsWith("image/") &&
        ["source", "extracted"].includes(a.kind));
    async function commit(execute: boolean) {
        setBusy(true);
        try {
            const baseline = {
                label: node.data.label,
                prompt: String(node.data.prompt ?? ""),
                feedback: String(node.data.feedback ?? ""),
                ...(node.type === "image"
                    ? {
                        sourceIds: node.data.sourceIds ?? [],
                        strategy: String(node.data.strategy ?? "edit"),
                    }
                    : {}),
                ...(node.type === "review"
                    ? { approved: node.data.approved === true }
                    : {}),
            };
            await save(nodeFieldChanges(baseline, {
                label,
                prompt,
                feedback,
                ...(node.type === "image" ? { sourceIds: sources, strategy } : {}),
                ...(node.type === "review" ? { approved } : {}),
            }));
            if (execute)
                await run();
            close();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    return (<Modal title={tr("{value0} \u00B7 \u8BBE\u7F6E", { value0: nodeLabels[node.type] })} close={close}>
      <div className="modal-body">
        <label>{tr("\u8282\u70B9\u540D\u79F0")}<input value={label} onChange={(e) => setLabel(e.target.value)}/>
        </label>
        <label>{tr("\u63D0\u793A\u8BCD")}<textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={5}/>
        </label>
        {node.type === "review" && (<label>{tr("\u4EBA\u5DE5\u68C0\u67E5\u72B6\u6001")}<select value={approved ? "approved" : "pending"} onChange={(e) => setApproved(e.target.value === "approved")}>
              <option value="pending">{tr("\u5F85\u786E\u8BA4\uFF0C\u6682\u4E0D\u6267\u884C\u4E0B\u6E38")}</option>
              <option value="approved">{tr("\u5DF2\u901A\u8FC7\uFF0C\u53EF\u7EE7\u7EED\u6267\u884C")}</option>
            </select>
          </label>)}
        {node.type === "image" && (<>
            <label>{tr("\u56FE\u7247\u5904\u7406\u65B9\u5F0F")}<select value={strategy} onChange={(e) => setStrategy(e.target.value)}>
                <option value="preserve">{tr("\u4FDD\u7559\u539F\u56FE\u5E76\u6392\u7248")}</option>
                <option value="edit">{tr("\u53C2\u8003\u539F\u56FE\u8FDB\u884C\u4FEE\u6539")}</option>
                <option value="generate">{tr("\u751F\u6210\u65B0\u7684\u89C6\u89C9\u753B\u9762")}</option>
              </select>
            </label>
            <div>
              <span className="label-text">{tr("\u53C2\u8003\u56FE\u7247")}</span>
              <div className="reference-grid">
                {images.map((a) => (<button key={a.id} className={sources.includes(a.id) ? "selected" : ""} onClick={() => setSources((v) => v.includes(a.id)
                    ? v.filter((id) => id !== a.id)
                    : [...v, a.id])}>
                    <img src={fileUrl(a)} alt={a.filename}/>
                    <span>{a.filename}</span>
                    {sources.includes(a.id) && <Check size={16}/>}
                  </button>))}
              </div>
              {!images.length && (<p className="subtle">{tr("\u6750\u6599\u89E3\u6790\u540E\uFF0C\u53EF\u5728\u8FD9\u91CC\u9009\u62E9\u63D0\u53D6\u7684\u56FE\u7247\u3002")}</p>)}
            </div>
          </>)}
        <label>{tr("\u8FD0\u8425 / \u5BA2\u6237\u4FEE\u6539\u610F\u89C1")}<textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder={tr("\u8BB0\u5F55\u672C\u6B21\u8FD4\u4FEE\u610F\u89C1\uFF0C\u5BA2\u6237\u65E0\u9700\u767B\u5F55\u5E73\u53F0\u3002")} rows={2}/>
        </label>
        {Boolean(node.data.repairRegion) && (<p className="subtle">{tr("\u5DF2\u9009\u62E9\u5C40\u90E8\u4FEE\u6539\u533A\u57DF\uFF0C\u6267\u884C\u65F6\u4FDD\u7559\u533A\u57DF\u5916\u5185\u5BB9\u3002")}</p>)}
        {error && (<p className="error" role="alert">
            {error}
          </p>)}
        <footer>
          <button disabled={busy} onClick={() => void remove()
            .then(close)
            .catch((e) => setError(e.message))}>{tr("\u79FB\u9664\u8282\u70B9")}</button>
          <button disabled={busy} onClick={() => void commit(false)}>{tr("\u4FDD\u5B58\u8BBE\u7F6E")}</button>
          <button className="primary" disabled={busy || node.type === "source"} onClick={() => void commit(true)}>
            {node.type === "image" ? tr("\u4FDD\u5B58\u5E76\u751F\u6210\u8FD9\u4E00\u5F20") : tr("\u4ECE\u6B64\u8282\u70B9\u7EE7\u7EED\u6267\u884C")}
          </button>
        </footer>
      </div>
    </Modal>);
}
export function NodeSettings(props: {
    node: WorkflowNode;
    assets: Asset[];
    graph: Workflow;
    definitions: NodeDefinition[];
    nodeRuns: NodeRun[];
    runs: Run[];
    save(data: Record<string, unknown>, sourcePorts?: SourcePorts): Promise<void>;
    close(): void;
    run(scope?: "node" | "downstream"): Promise<void>;
    remove(): Promise<void>;
    onView(asset: Asset): void;
    onEditSource?(nodeId: string): void;
}) {
    useLocale();
    const { node, definitions, graph, assets, close, save, run, remove } = props;
    const definition = definitions.find((d) => d.type === node.type && d.version === (node.definitionVersion ?? 1));
    const [data, setData] = useState(structuredClone(node.data));
    const [sourcePorts, setSourcePorts] = useState<SourcePorts>({});
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const formElement = useRef<HTMLDivElement>(null);
    const execution = nodeExecution(node.id, graph, props.nodeRuns, props.runs);
    const sources = promptSources({ ...node, data }, graph);
    const changedPorts = Object.values(sourcePorts).some(port => typeof port === "string" ? Boolean(port) : Object.values(port).some(Boolean));
    if (graph.schemaVersion !== 2 && nodeLabels[node.type])
        return <LegacyNodeSettings {...props}/>;
    function changeData(next: WorkflowNode["data"]) {
        setData(next);
        setError("");
    }
    function editSource(nodeId: string) {
        if (Object.keys(nodeFieldChanges(node.data, data)).length || changedPorts) {
            setError(tr("\u5F53\u524D\u8BBE\u7F6E\u5C1A\u672A\u4FDD\u5B58\uFF0C\u8BF7\u5148\u4FDD\u5B58\u8BBE\u7F6E\u518D\u5B9A\u4F4D\u63D0\u793A\u8BCD\u6765\u6E90\u3002"));
            return;
        }
        props.onEditSource?.(nodeId);
    }
    async function commit(scope?: "node" | "downstream") {
        const validation = definition ? nodeValidationErrors({ ...node, data }, definition, scope ? "run" : "save") : [];
        if (validation.length) {
            setError(validation.map(item => item.message).join("\n"));
            return;
        }
        const invalid = formElement.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input:invalid,textarea:invalid,select:invalid");
        if (invalid) {
            invalid.reportValidity();
            return;
        }
        setBusy(true);
        try {
            const changes = nodeFieldChanges(node.data, data);
            if (changedPorts)
                changes.inputsValues = data.inputsValues ?? {};
            await save(changes, sourcePorts);
            if (scope)
                await run(scope);
            close();
        }
        catch (e) {
            setError((e as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    return (<Modal title={tr("{value0} \u00B7 \u53C2\u6570\u4E0E\u7ED3\u679C", { value0: node.data.label })} close={close} wide className="node-inspector">
      <div ref={formElement} className="modal-body generic-settings">
        <label>{tr("\u8282\u70B9\u540D\u79F0")}<input required value={data.label} onChange={(e) => changeData({ ...data, label: e.target.value })}/>
        </label>
        {definition ? (<GenericFields definition={definition} node={{ ...node, data }} graph={graph} definitions={definitions} assets={assets} change={changeData} sourcePorts={sourcePorts} changeSourcePort={(name, port) => {
                setSourcePorts(current => ({ ...current, [name]: port }));
                setError("");
            }}/>) : (<p className="error">{tr("\u8282\u70B9\u5B9A\u4E49\u6682\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u7F16\u8F91\u5176\u53C2\u6570\u3002\u8BF7\u91CD\u65B0\u52A0\u8F7D\u76EE\u5F55\u3002")}</p>)}
        {data.needsRebind === true && (<p className="node-warning">{tr("\u6B64\u5DE5\u4F5C\u6D41\u6765\u81EA\u5176\u4ED6\u4EFB\u52A1\uFF0C\u8BF7\u91CD\u65B0\u7ED1\u5B9A\u7D20\u6750\u5E76\u68C0\u67E5\u53D8\u91CF\u8F93\u5165\u3002")}</p>)}
        {["image.generate", "image.edit"].includes(node.type) && sources.length > 0 && <section className="prompt-sources">
          <strong>{tr("\u5F53\u524D\u63D0\u793A\u8BCD\u6765\u6E90")}</strong>
          <p className="subtle">{tr("\u4EE5\u4E0B\u4E3A\u5F53\u524D\u8BBE\u7F6E\u4E2D\u7684\u7ED1\u5B9A\uFF1B\u5386\u53F2\u6267\u884C\u672A\u8BB0\u5F55\u7ED1\u5B9A\u6765\u6E90\uFF0C\u8BF7\u4EE5\u8BB0\u5F55\u4E2D\u7684\u5B9E\u9645\u63D0\u793A\u8BCD\u4E3A\u51C6\u3002")}</p>
          {sources.map(source => <div key={`${source.nodeId}.${source.path}`}>
            <span>{source.label} · {source.path}{source.exists ? "" : tr("\uFF08\u8282\u70B9\u5DF2\u5220\u9664\uFF09")}</span>{" "}
            {source.exists && props.onEditSource && <button type="button" disabled={busy} aria-label={tr("\u5B9A\u4F4D\u63D0\u793A\u8BCD\u6765\u6E90\uFF1A{value0}", { value0: source.label })} onClick={() => editSource(source.nodeId)}>{tr("\u5B9A\u4F4D\u5E76\u7F16\u8F91\u6765\u6E90")}</button>}
          </div>)}
          {sources.some(source => graph.nodes.some(item => item.id === source.nodeId && item.type === "document.extract")) && <p className="subtle">{tr("\u6587\u6863\u63D0\u53D6\u7ED3\u679C\u6765\u81EA\u6E90\u7D20\u6750\uFF1B\u53EF\u5728\u6765\u6E90\u8282\u70B9\u8C03\u6574\u8F93\u5165\uFF0C\u4E5F\u53EF\u5728\u672C\u8282\u70B9\u4FEE\u6539\u63D0\u793A\u8BCD\u7ED1\u5B9A\u3002\u5386\u53F2\u63D0\u793A\u8BCD\u4E0D\u4F1A\u968F\u4E4B\u6539\u5199\u3002")}</p>}
        </section>}
        <h3>{tr("\u6267\u884C\u8BB0\u5F55")}</h3>
        {!execution.canRun && <p className="node-warning">{execution.pending ? tr("\u8FD9\u4E2A\u8282\u70B9\u5DF2\u6709\u6392\u961F\u6216\u8FD0\u884C\u4E2D\u7684\u4EFB\u52A1\uFF0C\u53EF\u7EE7\u7EED\u4FEE\u6539\u8BBE\u7F6E\uFF0C\u5B8C\u6210\u540E\u518D\u63D0\u4EA4\u8FD0\u884C\u3002") : tr("\u5DF2\u6709\u63D0\u4EA4\u7ED3\u679C\u5C1A\u672A\u786E\u8BA4\uFF0C\u8BF7\u5148\u6838\u5B9E\uFF0C\u907F\u514D\u91CD\u590D\u63D0\u4EA4\u3002")}</p>}
        <NodeRuns runs={props.nodeRuns.filter((run) => run.nodeId === node.id)} assets={assets} onView={props.onView}/>
        {error && (<p className="error" role="alert">
            {error}
          </p>)}
        <footer>
          <button disabled={busy} onClick={() => void remove()
            .then(close)
            .catch((e) => setError(e.message))}>{tr("\u5220\u9664\u8282\u70B9")}</button>
          <button disabled={busy || !definition} onClick={() => void commit()}>{tr("\u4FDD\u5B58\u8BBE\u7F6E")}</button>
          <button disabled={busy || !definition || !execution.canRun} onClick={() => void commit("downstream")}>{tr("\u4FDD\u5B58\u5E76\u8FD0\u884C\u6B64\u8282\u70B9\u53CA\u4E0B\u6E38")}</button>
          <button className="primary" disabled={busy || !definition || !execution.canRun} onClick={() => void commit("node")}>
            {execution.record?.status === "failed" ? tr("\u4FDD\u5B58\u5E76\u91CD\u8DD1\u6B64\u8282\u70B9") : tr("\u4FDD\u5B58\u5E76\u8FD0\u884C\u6B64\u8282\u70B9")}
          </button>
        </footer>
      </div>
    </Modal>);
}
type Region = {
    x: number;
    y: number;
    width: number;
    height: number;
};
export function ImageViewer({ asset, versions = [], contentImage, onVersion, close, repair, canRepair = true, edit, onCite, }: {
    asset: Asset;
    versions?: Asset[];
    contentImage?: CanvasImageView;
    onVersion?(asset: Asset): void;
    close(): void;
    repair(region: Region, feedback: string): Promise<void>;
    canRepair?: boolean;
    edit?(feedback: string): Promise<void>;
    onCite?(): void;
}) {
    useLocale();
    const [selecting, setSelecting] = useState(false), [region, setRegion] = useState<Region | null>(null), [feedback, setFeedback] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
    const start = useRef<{
        x: number;
        y: number;
    } | null>(null);
    const image = useRef<HTMLImageElement>(null);
    const versionOf = (file: Asset) => contentImage ? contentImage.versions.find(v => v.assetId === file.id)?.version : file.version;
    const displayed = versionOf(asset);
    const history = [...versions].sort((a, b) => contentImage ? (versionOf(b) ?? 0) - (versionOf(a) ?? 0) : Date.parse(b.createdAt) - Date.parse(a.createdAt));
    function point(e: React.PointerEvent) {
        const box = image.current!.getBoundingClientRect();
        return {
            x: Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)),
            y: Math.max(0, Math.min(1, (e.clientY - box.top) / box.height)),
        };
    }
    return (<Modal title={`${asset.filename}${displayed !== undefined ? ` · V${displayed}` : ""}`} close={close} wide className="image-viewer">
      <div className="viewer-body">
        <div className="viewer-stage">
        <div className={`region-surface ${selecting ? "drawing" : ""}`} onPointerDown={(e) => {
            if (!selecting || !image.current)
                return;
            e.currentTarget.setPointerCapture(e.pointerId);
            start.current = point(e);
            setRegion(null);
        }} onPointerMove={(e) => {
            if (!start.current)
                return;
            const p = point(e), s = start.current;
            setRegion({
                x: Math.min(s.x, p.x),
                y: Math.min(s.y, p.y),
                width: Math.abs(p.x - s.x),
                height: Math.abs(p.y - s.y),
            });
        }} onPointerUp={() => (start.current = null)} onPointerCancel={() => (start.current = null)}>
          <img ref={image} src={fileUrl(asset)} alt={asset.filename} draggable={false}/>
          {region && (<span className="region-mark" style={{
                left: region.x * 100 + "%",
                top: region.y * 100 + "%",
                width: region.width * 100 + "%",
                height: region.height * 100 + "%",
            }}/>)}
        </div>
          <span className="viewer-filename">{asset.filename}</span>
        </div>
        <aside className="viewer-inspector">
          {edit && (<form className="repair-form" onSubmit={async (e) => {
                e.preventDefault();
                if (busy || !feedback.trim())
                    return;
                setBusy(true);
                setError("");
                try {
                    await edit(feedback.trim());
                }
                catch (e) {
                    setError((e as Error).message);
                }
                finally {
                    setBusy(false);
                }
            }}>
              <h2><SlidersHorizontal size={18}/>{tr("\u4FEE\u6539\u8FD9\u5F20\u56FE\u7247")}</h2>
              <p className="subtle">{tr("\u4EE5\u5F53\u524D\u9009\u4E2D\u7684\u56FE\u7247\u4F5C\u4E3A\u53C2\u8003\uFF0C\u751F\u6210\u540E\u4FDD\u7559\u5DF2\u6709\u7248\u672C\u3002")}</p>
              <label>{tr("\u4FEE\u6539\u8BF4\u660E")}<textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder={tr("\u4F8B\u5982\uFF0C\u4FDD\u6301\u4E3B\u4F53\u548C\u6587\u5B57\uFF0C\u5C06\u80CC\u666F\u6539\u4E3A\u6DF1\u8272\u3002")}/>
              </label>
              <div className="edit-reference">
                <img src={fileUrl(asset)} alt=""/>
                <span>{displayed !== undefined ? tr("\u672C\u6B21\u5E95\u56FE \u00B7 V{value0}", { value0: displayed }) : tr("\u672C\u6B21\u5E95\u56FE")}<small>{tr("\u4F5C\u4E3A\u672C\u6B21\u4FEE\u6539\u7684\u53C2\u8003\u56FE")}</small></span>
              </div>
              <button type="submit" className="primary" disabled={busy || !feedback.trim()}>
                <Sparkles size={16}/>{busy ? tr("\u6B63\u5728\u63D0\u4EA4\u2026") : tr("\u751F\u6210\u4FEE\u6539\u7248")}
              </button>
              {error && <p className="error" role="alert">{translateSystemText(error)}</p>}
            </form>)}
          <div className="viewer-actions">
            <a className="button" href={fileUrl(asset)} download={asset.filename}>
              <Download size={15}/>{tr("\u4E0B\u8F7D\u539F\u56FE")}</a>
            {!canRepair && onCite && (<button onClick={onCite}><MessageSquare size={15}/>{tr("\u5F15\u7528\u5230\u5BF9\u8BDD")}</button>)}
            {asset.nodeId && canRepair && (<button aria-pressed={selecting} onClick={() => setSelecting(!selecting)}>
                <Crop size={15}/>{tr("\u6846\u9009\u8FD4\u4FEE\u533A\u57DF")}</button>)}
          </div>
        {selecting && (<div className="repair-form">
            <p className="subtle">{tr("\u5728\u56FE\u7247\u4E0A\u62D6\u51FA\u77E9\u5F62\u533A\u57DF\uFF0C\u518D\u586B\u5199\u4FEE\u6539\u610F\u89C1\u3002")}</p>
            <textarea aria-label={tr("\u5C40\u90E8\u8FD4\u4FEE\u610F\u89C1")} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder={tr("\u4F8B\u5982\uFF1A\u53EA\u8C03\u6574\u6846\u5185\u80CC\u666F\uFF0C\u4FDD\u7559\u4EA7\u54C1\u548C\u6587\u5B57\u3002")}/>
            <button className="primary" disabled={busy ||
                !region ||
                region.width < 0.01 ||
                region.height < 0.01 ||
                !feedback.trim()} onClick={async () => {
                if (!region)
                    return;
                setBusy(true);
                try {
                    await repair(region, feedback);
                    close();
                }
                catch (e) {
                    setError((e as Error).message);
                }
                finally {
                    setBusy(false);
                }
            }}>
              <MessageSquare size={15}/>{tr("\u4EA4\u7ED9\u52A9\u624B\u4FEE\u6539")}</button>
            {error && <p className="error">{translateSystemText(error)}</p>}
          </div>)}
          {(history.length > 1 || displayed != null) && (<section className="viewer-versions" aria-label={tr("\u56FE\u7247\u7248\u672C")}>
              <h3><History size={15}/>{tr("\u56FE\u7247\u7248\u672C")}</h3>
              <div className="version-list">
                {history.map(version => (<button key={version.id} aria-pressed={version.id === asset.id} aria-label={tr("\u67E5\u770B\u56FE\u7247\u7248\u672C\uFF1A{value0}", { value0: versionOf(version) !== undefined ? `V${versionOf(version)}` : version.filename })} disabled={busy || !onVersion} onClick={() => onVersion?.(version)}>
                    <img src={fileUrl(version)} alt=""/>
                    <span>
                      {versionOf(version) !== undefined ? `V${versionOf(version)}` : version.filename}
                      <small>{new Date(version.createdAt).toLocaleString(getLocale())}</small>
                    </span>
                    {version.id === asset.id && <Check size={14}/>}
                  </button>))}
              </div>
            </section>)}
        </aside>
      </div>
    </Modal>);
}
