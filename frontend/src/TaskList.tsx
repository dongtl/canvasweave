import {t as tr,getLocale} from './i18n';
import {useLocale} from './i18n-react';
import { useMemo, useState, type ReactNode } from "react";
import { ArrowRight, FileText, FolderOpen, Image as ImageIcon, LayoutGrid, List, LoaderCircle, Plus, RefreshCw, Search, Trash2, Workflow as WorkflowIcon, X } from "lucide-react";
import type { Task } from "./generated/contracts";
interface Props {
    creation?: ReactNode;
    tasks: Task[];
    loading: boolean;
    onOpen(id: string): void;
    onCreate(): void;
    onRefresh(): void;
    onDelete(task: Task): void;
    deletingIds: string[];
}
function ProjectPreview({ task }: {
    task: Task;
}) {
    useLocale();
    const imageNodes = new Set(task.graph.nodes.filter(node => node.type.startsWith("image.") || node.type === "image" || node.type === "compose").map(node => node.id));
    const cover = task.messages.flatMap(message => message.refs ?? []).filter(ref => imageNodes.has(ref.nodeId)).at(-1);
    return <span className="task-preview" aria-hidden="true">
    {cover ? <img src={`/api/assets/${encodeURIComponent(cover.assetId)}/file`} alt="" loading="lazy" onError={event => { event.currentTarget.hidden = true; }}/>
            : <WorkflowIcon size={24}/>}
  </span>;
}
export function TaskList({ tasks, loading, onOpen, onCreate, onRefresh, onDelete, deletingIds, creation }: Props) {
    const locale=useLocale();
    const [query, setQuery] = useState("");
    const [sort, setSort] = useState("updated");
    const [view, setView] = useState<"list" | "grid">("list");
    const filtered = useMemo(() => {
        const term = query.trim().toLocaleLowerCase();
        return tasks.filter(task => !term || `${task.title} ${task.requirement}`.toLocaleLowerCase().includes(term))
            .sort((a, b) => sort === "name" ? a.title.localeCompare(b.title, getLocale())
            : sort === "created" ? b.createdAt.localeCompare(a.createdAt) : b.updatedAt.localeCompare(a.updatedAt));
    }, [tasks, query, sort, locale]);
    return <main className="task-home" id="projects" aria-busy={loading}>
    {creation}
    <header className="page-heading">
      <div><h1>{tr("\u9879\u76EE")}</h1><p>{tr("\u7BA1\u7406\u7D20\u6750\u3001\u5BF9\u8BDD\u548C\u5DE5\u4F5C\u6D41\uFF0C\u6BCF\u4E2A\u9879\u76EE\u72EC\u7ACB\u4FDD\u5B58\u3002")}</p></div>
      <button className="primary" onClick={onCreate}><Plus size={16}/>{tr("\u65B0\u5EFA\u9879\u76EE")}</button>
    </header>
    <div className="collection-toolbar">
      <label className="search-field"><Search size={16}/><input type="search" aria-label={tr("\u641C\u7D22\u9879\u76EE")} placeholder={tr("\u641C\u7D22\u9879\u76EE\u540D\u79F0\u6216\u9700\u6C42")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      <div className="collection-controls">
        <select aria-label={tr("\u9879\u76EE\u6392\u5E8F")} value={sort} onChange={event => setSort(event.target.value)}>
          <option value="updated">{tr("\u6700\u8FD1\u4FEE\u6539")}</option><option value="created">{tr("\u6700\u8FD1\u521B\u5EFA")}</option><option value="name">{tr("\u540D\u79F0\u6392\u5E8F")}</option>
        </select>
        <div className="view-toggle" aria-label={tr("\u9879\u76EE\u89C6\u56FE")}>
          <button aria-label={tr("\u5217\u8868\u89C6\u56FE")} aria-pressed={view === "list"} onClick={() => setView("list")}><List size={16}/></button>
          <button aria-label={tr("\u7F51\u683C\u89C6\u56FE")} aria-pressed={view === "grid"} onClick={() => setView("grid")}><LayoutGrid size={16}/></button>
        </div>
        <button className="icon-button" aria-label={tr("\u5237\u65B0\u9879\u76EE")} disabled={loading} onClick={onRefresh}><RefreshCw size={16} className={loading ? "spin" : undefined}/></button>
      </div>
    </div>
    {loading && !tasks.length ? <div className="collection-empty" role="status"><LoaderCircle className="spin"/><strong>{tr("\u6B63\u5728\u52A0\u8F7D\u9879\u76EE\u2026")}</strong></div>
            : !tasks.length ? <div className="collection-empty"><FolderOpen size={34}/><h2>{tr("\u521B\u5EFA\u4F60\u7684\u7B2C\u4E00\u4E2A\u9879\u76EE")}</h2><p>{tr("\u4E0A\u4F20 PPTX\u3001DOCX\u3001PDF \u6216\u56FE\u7247\uFF0C")}<br />{tr("\u4E5F\u53EF\u4EE5\u901A\u8FC7\u5BF9\u8BDD\u76F4\u63A5\u5F00\u59CB\u751F\u6210\u3002")}</p><button className="primary" aria-label={tr("\u521B\u5EFA\u7B2C\u4E00\u4E2A\u9879\u76EE")} onClick={onCreate}><Plus size={16}/>{tr("\u65B0\u5EFA\u9879\u76EE")}</button></div>
                : !filtered.length ? <div className="collection-empty"><Search size={30}/><h2>{tr("\u6CA1\u6709\u5339\u914D\u7684\u9879\u76EE")}</h2><p>{tr("\u8BD5\u8BD5\u5176\u4ED6\u540D\u79F0\u6216\u9700\u6C42\u5173\u952E\u8BCD\u3002")}</p><button onClick={() => setQuery("")}><X size={15}/>{tr("\u6E05\u9664\u641C\u7D22")}</button></div>
                    : view === "list" ? <div className="project-table-wrap"><table className="project-table">
        <thead><tr><th>{tr("\u9879\u76EE\u540D\u79F0")}</th><th>{tr("\u8282\u70B9")}</th><th>{tr("\u6700\u8FD1\u4FEE\u6539")}</th><th><span className="sr-only">{tr("\u64CD\u4F5C")}</span></th></tr></thead>
        <tbody>{filtered.map(task => <tr key={task.id}>
          <td><button className="project-row-open" disabled={deletingIds.includes(task.id)} onClick={() => onOpen(task.id)} aria-label={tr("\u6253\u5F00\u9879\u76EE\uFF1A{value0}", { value0: task.title })}>
            <span className="project-file-icon"><WorkflowIcon size={20}/></span><span><strong>{task.title}</strong><small>{task.requirement}</small></span>
          </button></td>
          <td className="project-node-count">{task.graph.nodes.length}</td>
          <td className="project-date"><time dateTime={task.updatedAt}>{new Date(task.updatedAt).toLocaleString(getLocale(), { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</time></td>
          <td><button className="project-delete icon-button" disabled={deletingIds.includes(task.id)} onClick={() => onDelete(task)} aria-label={tr("\u5220\u9664\u9879\u76EE\uFF1A{value0}", { value0: task.title })} title={tr("\u5220\u9664\u9879\u76EE")}>{deletingIds.includes(task.id) ? <LoaderCircle size={15} className="spin"/> : <Trash2 size={15}/>}</button></td>
        </tr>)}</tbody>
      </table></div>
                        : <div className="task-list">{filtered.map(task => <article key={task.id} className="task-card">
        <button className="task-entry" disabled={deletingIds.includes(task.id)} onClick={() => onOpen(task.id)} aria-label={tr("\u6253\u5F00\u9879\u76EE\uFF1A{value0}", { value0: task.title })}>
          <ProjectPreview task={task}/><span className="task-entry-content"><strong>{task.title}</strong><span className="task-entry-requirement">{task.requirement}</span><small>{task.graph.nodes.length}{tr(" \u4E2A\u8282\u70B9 \u00B7 ")}{new Date(task.updatedAt).toLocaleDateString(getLocale())}</small></span><span className="task-entry-open"><ArrowRight size={16}/></span>
        </button>
        <button className="task-delete icon-button" disabled={deletingIds.includes(task.id)} onClick={() => onDelete(task)} aria-label={tr("\u5220\u9664\u9879\u76EE\uFF1A{value0}", { value0: task.title })} title={tr("\u5220\u9664\u9879\u76EE")}>{deletingIds.includes(task.id) ? <LoaderCircle size={16} className="spin"/> : <Trash2 size={16}/>}</button>
      </article>)}</div>}
    {!!tasks.length && <footer className="collection-count" role="status">{query.trim() ? tr("\u627E\u5230 {value0} \u4E2A\u9879\u76EE\uFF0C\u5171 {value1} \u4E2A", { value0: filtered.length, value1: tasks.length }) : tr("\u5171 {value0} \u4E2A\u9879\u76EE", { value0: tasks.length })}{loading && tr(" \u00B7 \u6B63\u5728\u66F4\u65B0\u2026")}</footer>}
    <div className="project-capabilities"><span><FileText size={14}/>PPTX / DOCX / PDF</span><span><ImageIcon size={14}/>{tr("\u56FE\u7247\u751F\u6210\u4E0E\u4FEE\u6539")}</span><span><WorkflowIcon size={14}/>{tr("\u81EA\u7531\u7F16\u6392\u5DE5\u4F5C\u6D41")}</span></div>
  </main>;
}
