import {t as tr,getLocale,localizedRecord} from './i18n';
import {useLocale} from './i18n-react';
import { useMemo, useState } from "react";
import { Download, FileText, Image as ImageIcon, Images, LocateFixed, Search, Upload } from "lucide-react";
import type { Asset, Workflow } from "./generated/contracts";
import { fileUrl } from "./api";
const kindLabels: Record<Asset["kind"], string> = localizedRecord({ source: "原始资料", extracted: "提取内容", generated: "生成结果", layout: "排版结果", export: "导出文件" });
const categories = ["all", "source", "extracted", "generated", "layout", "export"] as const;
function formatBytes(asset: Asset) {
    const storage = asset.metadata.storage as {
        byteSize?: number;
    } | undefined;
    const size = storage?.byteSize;
    if (typeof size !== "number")
        return tr("\u672A\u8BB0\u5F55");
    if (size < 1024)
        return `${size} B`;
    if (size < 1024 * 1024)
        return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
export function ProjectAssets({ assets, graph, busy, onUpload, onView, onLocate }: {
    assets: Asset[];
    graph: Workflow;
    busy: boolean;
    onUpload(): void;
    onView(asset: Asset): void;
    onLocate(nodeId: string, assetId?: string): void;
}) {
    useLocale();
    const [query, setQuery] = useState("");
    const [kind, setKind] = useState<(typeof categories)[number]>("all");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const filtered = useMemo(() => assets.filter(asset => (kind === "all" || asset.kind === kind) && asset.filename.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (b.version ?? 0) - (a.version ?? 0)), [assets, kind, query]);
    const selected = filtered.find(asset => asset.id === selectedId) ?? filtered[0];
    const node = graph.nodes.find(node => node.id === selected?.nodeId);
    const source = assets.find(asset => asset.id === selected?.sourceId);
    const versions = selected?.nodeId ? new Set(assets.filter(asset => asset.nodeId === selected.nodeId && asset.kind === selected.kind && asset.version != null && asset.mimeType.startsWith("image/")).map(asset => asset.version)).size : 0;
    const date = (value: string) => new Date(value).toLocaleString(getLocale());
    return <main className="collection-page asset-page">
    <header className="page-heading"><div><h1>{tr("\u9879\u76EE\u7D20\u6750")}</h1><p>{tr("\u4E0A\u4F20\u6587\u4EF6\u3001\u63D0\u53D6\u5185\u5BB9\u4E0E\u751F\u6210\u7ED3\u679C\uFF0C\u6309\u6765\u6E90\u548C\u7248\u672C\u67E5\u770B\u3002")}</p></div><button className="primary" disabled={busy} onClick={onUpload}><Upload size={16}/>{tr("\u4E0A\u4F20\u7D20\u6750")}</button></header>
    <div className="collection-toolbar">
      <div className="filter-tabs" aria-label={tr("\u7D20\u6750\u5206\u7C7B")}>{categories.filter(category => category === "all" || category === "source" || assets.some(asset => asset.kind === category)).map(category => <button key={category} aria-pressed={kind === category} onClick={() => setKind(category)}>
        {category === "all" ? tr("\u5168\u90E8") : kindLabels[category]}<span>{category === "all" ? assets.length : assets.filter(asset => asset.kind === category).length}</span>
      </button>)}</div>
      <label className="search-field"><Search size={16}/><input type="search" aria-label={tr("\u641C\u7D22\u9879\u76EE\u7D20\u6750")} placeholder={tr("\u641C\u7D22\u6587\u4EF6\u540D")} value={query} onChange={event => setQuery(event.target.value)}/></label>
    </div>
    {!assets.length ? <div className="collection-empty"><Images size={34}/><h2>{tr("\u9879\u76EE\u4E2D\u8FD8\u6CA1\u6709\u7D20\u6750")}</h2><p>{tr("\u4E0A\u4F20\u53C2\u8003\u6587\u4EF6\uFF0C\u6216\u5728\u753B\u5E03\u4E2D\u751F\u6210\u56FE\u7247\u3002")}<br />{tr("\u539F\u59CB\u8D44\u6599\u548C\u540E\u7EED\u7ED3\u679C\u90FD\u4F1A\u4FDD\u7559\u5728\u8FD9\u91CC\u3002")}</p><button onClick={onUpload} disabled={busy}><Upload size={16}/>{tr("\u4E0A\u4F20\u7D20\u6750")}</button></div>
            : !filtered.length ? <div className="collection-empty"><Search size={30}/><h2>{tr("\u6CA1\u6709\u5339\u914D\u7684\u7D20\u6750")}</h2><button onClick={() => { setQuery(""); setKind("all"); }}>{tr("\u6E05\u9664\u7B5B\u9009")}</button></div>
                : <div className="asset-layout">
        <div className="asset-index" aria-label={tr("\u9879\u76EE\u7D20\u6750\u5217\u8868")}>{filtered.map(asset => <button key={asset.id} className={`asset-row ${selected?.id === asset.id ? "selected" : ""}`} aria-pressed={selected?.id === asset.id} onClick={() => setSelectedId(asset.id)}>
          <span className="asset-thumb">{asset.mimeType.startsWith("image/") ? <img loading="lazy" src={fileUrl(asset)} alt=""/> : <FileText size={23}/>}</span>
          <span className="asset-row-text"><strong>{asset.filename}</strong><small>{kindLabels[asset.kind]}{asset.version != null && ` · V${asset.version}`}{asset.page != null && tr(" \u00B7 \u7B2C {value0} \u9875", { value0: asset.page })}</small></span>
          <span className="asset-row-date">{new Date(asset.createdAt).toLocaleDateString(getLocale())}</span>
        </button>)}</div>
        {selected && <aside className="asset-detail" aria-label={tr("\u7D20\u6750\u8BE6\u60C5")}>
          <header><h2>{tr("\u7D20\u6750\u8BE6\u60C5")}</h2></header>
          <strong className="asset-filename">{selected.filename}</strong>
          {selected.mimeType.startsWith("image/") ? <button className="asset-large-preview" onClick={() => onView(selected)} aria-label={tr("\u9884\u89C8\u7D20\u6750\uFF1A{value0}", { value0: selected.filename })}><img src={fileUrl(selected)} alt={selected.filename}/></button> : <div className="asset-document-preview"><FileText size={36}/><span>{selected.filename.split(".").at(-1)?.toUpperCase()}</span></div>}
          <dl className="metadata-list">
            <div><dt>{tr("\u7C7B\u578B")}</dt><dd>{kindLabels[selected.kind]} · {selected.mimeType}</dd></div>
            {selected.version != null && <div><dt>{tr("\u7248\u672C")}</dt><dd>V{selected.version}{versions > 1 && tr(" \u00B7 \u540C\u8282\u70B9\u5171 {value0} \u4E2A\u56FE\u7247\u7248\u672C", { value0: versions })}</dd></div>}
            <div><dt>{tr("\u6587\u4EF6\u5927\u5C0F")}</dt><dd>{formatBytes(selected)}</dd></div>
            {selected.nodeId && <div><dt>{tr("\u6765\u6E90\u8282\u70B9")}</dt><dd>{node?.data.label ?? tr("\u539F\u8282\u70B9\u5DF2\u5220\u9664\uFF0C\u6587\u4EF6\u4ECD\u4FDD\u7559")}</dd></div>}
            {source && <div><dt>{tr("\u6765\u6E90\u6587\u4EF6")}</dt><dd>{source.filename}</dd></div>}
            <div><dt>{tr("\u4FDD\u5B58\u65F6\u95F4")}</dt><dd>{date(selected.createdAt)}</dd></div>
          </dl>
          <div className="detail-actions">
            {selected.mimeType.startsWith("image/") && <button className="primary" onClick={() => onView(selected)}><ImageIcon size={15}/>{tr("\u9884\u89C8\u4E0E\u4FEE\u6539")}</button>}
            {node && <button onClick={() => onLocate(node.id, selected.id)}><LocateFixed size={15}/>{tr("\u5B9A\u4F4D\u6765\u6E90\u8282\u70B9")}</button>}
            <a className="button" href={fileUrl(selected)} download={selected.filename}><Download size={15}/>{tr("\u4E0B\u8F7D\u6587\u4EF6")}</a>
          </div>
          <details className="technical-details"><summary>{tr("\u6587\u4EF6\u8BB0\u5F55")}</summary><dl className="metadata-list"><div><dt>{tr("\u7D20\u6750 ID")}</dt><dd>{selected.id}</dd></div><div><dt>{tr("\u672C\u5730\u5143\u6570\u636E")}</dt><dd><pre>{JSON.stringify(selected.metadata, null, 2)}</pre></dd></div></dl></details>
        </aside>}
      </div>}
    {!!filtered.length && <footer className="collection-count" role="status">{tr("\u663E\u793A ")}{filtered.length}{tr(" \u4E2A\u6587\u4EF6 \u00B7 \u539F\u59CB\u8D44\u6599\u4E0E\u5386\u53F2\u7248\u672C\u5747\u4FDD\u7559")}</footer>}
  </main>;
}
