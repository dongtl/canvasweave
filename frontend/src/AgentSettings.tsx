import {t as tr,getLocale,translateSystemText} from './i18n';
import {useLocale,LanguageSwitcher} from './i18n-react';
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import type { AgentResourceChanges, AgentResources, VersionedSkill } from "./agent-collaboration";
import { shortResourceVersion } from "./agent-collaboration";
import { buildSkillChange, createSkillDraft, skillDraftChanged, type SkillDraft } from "./skill-editor";
import "./AgentSettings.css";
type Selection = {
    kind: "instruction" | "role" | "skill";
    id: string;
};
type ResourceDraft = {
    selection: Selection;
    draft: string;
    tools: string;
    skills: string;
    skill: SkillDraft;
    version?: string;
};
const resourceKey = (item: Selection) => item.kind + ":" + item.id;
function resourceVersion(resources: AgentResources | null, selection: Selection) {
    if (selection.kind === "role")
        return resources?.roles.find(item => item.id === selection.id)?.version;
    if (selection.kind === "skill")
        return resources?.skills.find(item => item.id === selection.id)?.version;
    return resources?.instructions.find(item => item.name === selection.id)?.version;
}
type DeleteTarget = Pick<VersionedSkill, "id" | "name" | "version">;
export function AgentSettings({ close }: {
    close: () => void;
}) {
    useLocale();
    const [resources, setResources] = useState<AgentResources | null>(null);
    const [selection, setSelection] = useState<Selection | null>(null);
    const [draft, setDraft] = useState("");
    const [toolsDraft, setToolsDraft] = useState("");
    const [skillsDraft, setSkillsDraft] = useState("");
    const [skillDraft, setSkillDraft] = useState<SkillDraft>(() => createSkillDraft());
    const drafts = useRef(new Map<string, ResourceDraft>());
    const deletedOrigins = useRef(new Set<string>());
    const [baseVersion, setBaseVersion] = useState<string>();
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
    const [deleteError, setDeleteError] = useState("");
    const deletePending = useRef(false);
    const settingsDialog = useRef<HTMLElement>(null);
    const deleteDialog = useRef<HTMLDialogElement>(null);
    const deleteTrigger = useRef<HTMLButtonElement>(null);
    const cancelButton = useRef<HTMLButtonElement>(null);
    useEffect(() => { void api.agentResources().then(setResources).catch(reason => setError((reason as Error).message)); }, []);
    useEffect(() => {
        const dialog = deleteDialog.current;
        if (deleteTarget && dialog && !dialog.open) {
            dialog.showModal();
            cancelButton.current?.focus();
        }
    }, [deleteTarget]);
    const instruction = selection?.kind === "instruction" ? resources?.instructions.find(item => item.name === selection.id) : undefined;
    const role = selection?.kind === "role" ? resources?.roles.find(item => item.id === selection.id) : undefined;
    const skill = selection?.kind === "skill" ? resources?.skills.find(item => item.id === selection.id) : undefined;
    const creatingSkill = selection?.kind === "skill" && selection.id === "";
    const missing = selection && !creatingSkill && !instruction && !role && !skill;
    const deletedOrigin = Boolean(selection && deletedOrigins.current.has(resourceKey(selection)));
    const changedOrigin = Boolean(selection?.id && !missing && (deletedOrigin || baseVersion !== resourceVersion(resources, selection)));
    const linkedRoles = deleteTarget ? resources?.roles.filter(item => item.skills.includes(deleteTarget.id)) ?? [] : [];
    const dirty = selection?.kind === "skill"
        ? skillDraftChanged(skillDraft, skill)
        : role ? draft !== role.instructions || toolsDraft !== role.tools.join("\n") || skillsDraft !== role.skills.join("\n")
            : Boolean(selection && draft !== instruction?.content);
    const removedDrafts = Array.from(drafts.current.values()).filter(({ selection }) => selection.id && !resourceVersion(resources, selection));
    function loadEditor(next: Selection, list: AgentResources | null, saved?: ResourceDraft) {
        const sourceRole = next.kind === "role" ? list?.roles.find(item => item.id === next.id) : undefined;
        const sourceSkill = next.kind === "skill" ? list?.skills.find(item => item.id === next.id) : undefined;
        const sourceText = next.kind === "instruction" ? list?.instructions.find(item => item.name === next.id)?.content : sourceRole?.instructions;
        setSelection(next);
        setBaseVersion(saved ? saved.version : resourceVersion(list, next));
        setDraft(saved?.draft ?? sourceText ?? "");
        setToolsDraft(saved?.tools ?? sourceRole?.tools.join("\n") ?? "");
        setSkillsDraft(saved?.skills ?? sourceRole?.skills.join("\n") ?? "");
        if (next.kind === "skill")
            setSkillDraft(saved?.skill ?? createSkillDraft(sourceSkill));
    }
    function select(kind: Selection["kind"], id: string) {
        if (selection?.kind === kind && selection.id === id)
            return;
        if (selection) {
            const key = resourceKey(selection);
            if (dirty || deletedOrigin)
                drafts.current.set(key, { selection, draft, tools: toolsDraft, skills: skillsDraft, skill: skillDraft, version: baseVersion });
            else
                drafts.current.delete(key);
        }
        const next = { kind, id }, key = resourceKey(next);
        const saved = drafts.current.get(key);
        drafts.current.delete(key);
        loadEditor(next, resources, saved);
        setError("");
        setNotice("");
    }
    function receiveResources(latest: AgentResources) {
        const edited = [...Array.from(drafts.current.values(), item => item.selection), ...(selection ? [selection] : [])];
        for (const item of edited)
            if (item.id && !resourceVersion(latest, item))
                deletedOrigins.current.add(resourceKey(item));
        setResources(latest);
    }
    function openCurrentVersion() {
        if (!selection || !window.confirm(tr("\u653E\u5F03\u6B64\u8D44\u6E90\u7684\u65E7\u8349\u7A3F\uFF0C\u8F7D\u5165\u5F53\u524D\u7248\u672C\uFF1F")))
            return;
        deletedOrigins.current.delete(resourceKey(selection));
        loadEditor(selection, resources);
        setError("");
        setNotice("");
    }
    function newSkill() { select("skill", ""); }
    function requestClose() {
        if (busy || deleteTarget)
            return;
        if ((dirty || drafts.current.size) && !window.confirm(tr("\u653E\u5F03\u6240\u6709\u672A\u4FDD\u5B58\u7684 Agent \u8BBE\u7F6E\u8349\u7A3F\u5E76\u5173\u95ED\uFF1F")))
            return;
        close();
    }
    useEffect(() => {
        function escape(event: KeyboardEvent) {
            if (event.key === "Escape" && !deleteTarget) {
                event.preventDefault();
                requestClose();
            }
        }
        window.addEventListener("keydown", escape);
        return () => window.removeEventListener("keydown", escape);
    });
    async function reload() {
        setBusy(true);
        setError("");
        try {
            const latest = await api.agentResources();
            receiveResources(latest);
            if (selection && !dirty && !deletedOrigin && resourceVersion(latest, selection))
                loadEditor(selection, latest);
            setNotice(tr("\u8D44\u6E90\u5217\u8868\u5DF2\u5237\u65B0\uFF0C\u672A\u4FDD\u5B58\u8349\u7A3F\u4ECD\u4FDD\u7559\uFF1B\u8BF7\u6838\u5BF9\u540E\u4FDD\u5B58\u3002"));
        }
        catch (reason) {
            setError((reason as Error).message);
        }
        finally {
            setBusy(false);
        }
    }
    function showError(reason: unknown) {
        setError(reason instanceof ApiError && reason.status === 409
            ? tr("\u7248\u672C\u5DF2\u53D8\u5316\uFF0C\u8349\u7A3F\u5DF2\u4FDD\u7559\u3002\u8BF7\u5237\u65B0\u8D44\u6E90\u3001\u6838\u5BF9\u6700\u65B0\u7248\u672C\u540E\u518D\u4FDD\u5B58\u3002") : (reason as Error).message);
    }
    async function save() {
        if (!resources || !selection || missing || changedOrigin)
            return;
        setBusy(true);
        setError("");
        setNotice("");
        try {
            let changes: AgentResourceChanges;
            if (selection.kind === "skill") {
                const change = buildSkillChange(skillDraft, skill);
                if (creatingSkill && resources.skills.some(item => item.id === change.id))
                    throw new Error(tr("\u8BE5 Skill ID \u5DF2\u5B58\u5728\uFF0C\u8BF7\u9009\u62E9\u73B0\u6709 Skill \u7F16\u8F91\uFF0C\u6216\u4F7F\u7528\u5176\u4ED6 ID\u3002"));
                changes = { skills: [{ ...change, ...(baseVersion ? { version: baseVersion } : {}) }] };
            }
            else if (role) {
                changes = { roles: [{ ...role, version: baseVersion ?? role.version, instructions: draft, tools: toolsDraft.split(/\r?\n/).map(value => value.trim()).filter(Boolean), skills: skillsDraft.split(/\r?\n/).map(value => value.trim()).filter(Boolean) }] };
            }
            else if (instruction)
                changes = { instructions: [{ ...instruction, version: baseVersion ?? instruction.version, content: draft }] };
            else
                return;
            const updated = await api.saveAgentResources(changes);
            receiveResources(updated);
            if (selection.kind === "skill") {
                const saved = updated.skills.find(item => item.id === changes.skills?.[0].id);
                if (saved) {
                    setBaseVersion(saved.version);
                    setSelection({ kind: "skill", id: saved.id });
                    setSkillDraft(createSkillDraft(saved));
                }
            }
            else if (role) {
                const saved = updated.roles.find(item => item.id === role.id);
                if (saved) {
                    setBaseVersion(saved.version);
                    setDraft(saved.instructions);
                    setToolsDraft(saved.tools.join("\n"));
                    setSkillsDraft(saved.skills.join("\n"));
                }
            }
            else {
                const saved = updated.instructions.find(item => item.name === instruction?.name);
                if (saved) {
                    setBaseVersion(saved.version);
                    setDraft(saved.content);
                }
            }
            setNotice(tr("\u5DF2\u4FDD\u5B58\uFF0C\u4E0B\u4E00\u8F6E\u751F\u6548\uFF1B\u5F53\u524D\u8FD0\u884C\u4F7F\u7528\u539F\u7248\u672C\u3002"));
        }
        catch (reason) {
            showError(reason);
        }
        finally {
            setBusy(false);
        }
    }
    function openDelete({ id, name, version }: DeleteTarget) {
        setDeleteError("");
        setDeleteTarget({ id, name, version });
    }
    function cancelDelete() {
        if (deletePending.current)
            return;
        deleteDialog.current?.close();
        setDeleteTarget(null);
        deleteTrigger.current?.focus({ preventScroll: true });
    }
    async function deleteSkill() {
        if (!deleteTarget || deletePending.current)
            return;
        const { id, name, version } = deleteTarget;
        deletePending.current = true;
        setBusy(true);
        setError("");
        setNotice("");
        setDeleteError("");
        try {
            receiveResources(await api.saveAgentResources({ deleteSkills: [{ id, expectedVersion: version }] }));
            deleteDialog.current?.close();
            deletedOrigins.current.delete(resourceKey({ kind: "skill", id }));
            setSelection(null);
            setDeleteTarget(null);
            setNotice(tr("\u5DF2\u5220\u9664 Skill\u300C{value0}\u300D\u3002\u4E0B\u4E00\u8F6E\u5C06\u4E0D\u518D\u52A0\u8F7D\uFF0C\u5F53\u524D\u8FD0\u884C\u4FDD\u6301\u539F\u7248\u672C\u3002", { value0: name }));
            settingsDialog.current?.focus({ preventScroll: true });
        }
        catch (reason) {
            setDeleteError(reason instanceof ApiError && reason.status === 409
                ? tr("\u7248\u672C\u5DF2\u53D8\u5316\uFF0C\u8349\u7A3F\u5DF2\u4FDD\u7559\u3002\u8BF7\u53D6\u6D88\u786E\u8BA4\u5E76\u5237\u65B0\u8D44\u6E90\uFF0C\u6838\u5BF9\u6700\u65B0\u7248\u672C\u540E\u91CD\u65B0\u5220\u9664\u3002") : (reason as Error).message);
        }
        finally {
            deletePending.current = false;
            setBusy(false);
        }
    }
    function updateAttachment(index: number, change: Partial<SkillDraft["files"][number]>) {
        setSkillDraft(value => ({ ...value, files: value.files.map((file, i) => i === index ? { ...file, ...change } : file) }));
    }
    return <div className="agent-settings-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget)
        requestClose(); }}>
    <section ref={settingsDialog} className="agent-settings" role="dialog" aria-modal="true" aria-label={tr("Agent \u8BBE\u7F6E")} tabIndex={-1}>
      <header><div><strong>{tr("Agent \u8BBE\u7F6E")}</strong><small>{tr("\u6307\u4EE4\u3001\u89D2\u8272\u4E0E Skill \u8D44\u6E90")}</small></div><div className="agent-settings-actions"><LanguageSwitcher/><button type="button" disabled={busy} onClick={() => void reload()}>{tr("\u5237\u65B0\u8D44\u6E90")}</button><button type="button" disabled={busy} onClick={requestClose} aria-label={tr("\u5173\u95ED Agent \u8BBE\u7F6E")}>×</button></div></header>
      {error && <p className="agent-inline-error agent-settings-feedback" role="alert">{translateSystemText(error)}</p>}
      {notice && <p className="agent-settings-feedback" role="status">{translateSystemText(notice)}</p>}
      {!resources ? <p className="agent-settings-feedback">{error ? tr("\u914D\u7F6E\u52A0\u8F7D\u5931\u8D25\uFF0C\u8BF7\u5237\u65B0\u8D44\u6E90\u91CD\u8BD5\u3002") : tr("\u6B63\u5728\u52A0\u8F7D\u914D\u7F6E\u2026")}</p> : <div className="agent-settings-body">
        <nav aria-label={tr("Agent \u8D44\u6E90")}>
          <h3>{tr("\u6307\u4EE4\u6587\u4EF6")}</h3>{resources.instructions.map(item => <button type="button" disabled={busy} key={item.name} className={selection?.kind === "instruction" && selection.id === item.name ? "selected" : ""} onClick={() => select("instruction", item.name)}>{item.name} <small title={item.version}>V{shortResourceVersion(item.version)}</small></button>)}
          <h3>{tr("\u89D2\u8272")}</h3>{resources.roles.map(item => <button type="button" disabled={busy} key={item.id} className={selection?.kind === "role" && selection.id === item.id ? "selected" : ""} onClick={() => select("role", item.id)}>{item.name} <small title={item.version}>V{shortResourceVersion(item.version)}</small></button>)}
          <h3>Skill</h3><button type="button" disabled={busy} className={creatingSkill ? "selected" : ""} onClick={newSkill}>{tr("\uFF0B \u65B0\u589E Skill")}</button>
          {resources.skills.map(item => <button type="button" disabled={busy} key={item.id} className={selection?.kind === "skill" && selection.id === item.id ? "selected" : ""} onClick={() => select("skill", item.id)}>{item.name} <small title={item.version}>V{shortResourceVersion(item.version)}{item.enabled === false ? tr(" \u00B7 \u5DF2\u505C\u7528") : ""}</small></button>)}
          {removedDrafts.map(({ selection: item }) => <button type="button" disabled={busy} key={resourceKey(item)} onClick={() => select(item.kind, item.id)}>{item.id}{tr(" \u00B7 \u5DF2\u5220\u9664\u8D44\u6E90\u7684\u8349\u7A3F")}</button>)}
        </nav>
        <div className="agent-resource-editor">{selection ? <>
          <h3>{creatingSkill ? tr("\u65B0\u589E Skill") : instruction?.name ?? role?.name ?? skill?.name ?? selection.id}</h3>
          {missing && <p role="alert">{tr("\u6B64\u8D44\u6E90\u5DF2\u88AB\u5220\u9664\u3002\u8349\u7A3F\u4ECD\u4FDD\u7559\uFF0C\u8BF7\u5148\u590D\u5236\u9700\u8981\u7684\u5185\u5BB9\u3002")}</p>}
          {changedOrigin && <p role="alert">{tr("\u8FD9\u4EFD\u8349\u7A3F\u5C5E\u4E8E\u65E7\u7248\u672C\u3002\u8BF7\u5148\u590D\u5236\u9700\u8981\u7684\u5185\u5BB9\uFF0C\u518D\u8F7D\u5165\u5F53\u524D\u7248\u672C\u3002 ")}<button type="button" disabled={busy} onClick={openCurrentVersion}>{tr("\u8F7D\u5165\u5F53\u524D\u7248\u672C")}</button></p>}
          {selection.kind === "skill" ? <>
            <p className="subtle">{tr("\u4FDD\u5B58\u540E\u4E0B\u4E00\u8F6E\u751F\u6548\u3002\u505C\u7528\u540E\u4E0D\u518D\u53D1\u73B0\u6216\u8BFB\u53D6\u6B64 Skill\uFF1B\u5F53\u524D\u8FD0\u884C\u4FDD\u6301\u539F\u7248\u672C\u3002\u811A\u672C\u9644\u4EF6\u4F5C\u4E3A\u6587\u672C\u7BA1\u7406\u3002")}</p>
            <div className="skill-metadata">
              <label>Skill ID<input value={skillDraft.id} disabled={busy || !creatingSkill} onChange={event => setSkillDraft(value => ({ ...value, id: event.target.value }))} placeholder={tr("\u4F8B\u5982 source-reading")} maxLength={64}/></label>
              <label>{tr("\u540D\u79F0")}<input value={skillDraft.name} disabled={busy} onChange={event => setSkillDraft(value => ({ ...value, name: event.target.value }))} maxLength={200}/></label>
              <label>{tr("\u9002\u7528\u8BF4\u660E")}<textarea aria-label={tr("\u9002\u7528\u8BF4\u660E")} className="agent-list-editor" value={skillDraft.description} disabled={busy} onChange={event => setSkillDraft(value => ({ ...value, description: event.target.value }))} maxLength={4000}/></label>
              <label className="skill-enabled"><input type="checkbox" checked={skillDraft.enabled} disabled={busy} onChange={event => setSkillDraft(value => ({ ...value, enabled: event.target.checked }))}/>{tr("\u542F\u7528 Skill")}</label>
            </div>
            <label>{tr("SKILL.md \u6B63\u6587")}<textarea aria-label={tr("SKILL.md \u6B63\u6587")} value={skillDraft.content} disabled={busy} onChange={event => setSkillDraft(value => ({ ...value, content: event.target.value }))} spellCheck={false}/></label>
            <section className="skill-files"><h4>{tr("\u53C2\u8003\u6587\u4EF6\u4E0E\u811A\u672C \u00B7 ")}{skillDraft.files.length}{tr(" \u4E2A\u9644\u4EF6")}</h4>
              <p className="subtle">{tr("\u4F7F\u7528\u76F8\u5BF9\u8DEF\u5F84\uFF0C\u5982 references/checks.md\u3002\u9644\u4EF6\u4E0E\u6B63\u6587\u4E00\u8D77\u6309\u7248\u672C\u4FDD\u5B58\u3002")}</p>
              {skillDraft.files.map((file, index) => <details key={index} className="skill-attachment" open>
                <summary>{file.path || tr("\u65B0\u9644\u4EF6 {value0}", { value0: index + 1 })}</summary>
                <label>{tr("\u9644\u4EF6\u8DEF\u5F84 ")}{index + 1}<input value={file.path} disabled={busy} onChange={event => updateAttachment(index, { path: event.target.value })} placeholder="references/checks.md"/></label>
                <label>{tr("\u9644\u4EF6\u5185\u5BB9 ")}{index + 1}<textarea aria-label={tr("\u9644\u4EF6\u5185\u5BB9 {value0}", { value0: index + 1 })} value={file.content} disabled={busy} onChange={event => updateAttachment(index, { content: event.target.value })} spellCheck={false}/></label>
                <button type="button" disabled={busy} onClick={() => setSkillDraft(value => ({ ...value, files: value.files.filter((_, i) => i !== index) }))}>{tr("\u79FB\u9664\u9644\u4EF6")}</button>
              </details>)}
              <button type="button" disabled={busy || skillDraft.files.length >= 100} onClick={() => setSkillDraft(value => ({ ...value, files: [...value.files, { path: "", content: "" }] }))}>{tr("\uFF0B \u6DFB\u52A0\u9644\u4EF6")}</button>
            </section>
          </> : <>
            {role?.description && <p>{role.description}</p>}
            <label>{role ? tr("\u89D2\u8272\u6307\u4EE4") : tr("\u5B8C\u6574\u8BF4\u660E")}<textarea value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} spellCheck={false}/></label>
            {role && <><p className="subtle">{tr("\u6BCF\u884C\u4E00\u4E2A\u5DF2\u6709\u5DE5\u5177\u6216 Skill ID\u3002\u89D2\u8272\u53EA\u80FD\u4F7F\u7528\u5E73\u53F0\u5DF2\u6CE8\u518C\u7684\u5DE5\u5177\uFF1B\u586B\u5199\u65B0\u540D\u79F0\u4E0D\u4F1A\u521B\u5EFA\u5DE5\u5177\u6216\u8D4B\u4E88\u65B0\u80FD\u529B\u3002")}</p><label>{tr("\u53EF\u7528\u5DE5\u5177")}<textarea className="agent-list-editor" value={toolsDraft} disabled={busy} onChange={event => setToolsDraft(event.target.value)} spellCheck={false}/></label><label>{tr("\u5173\u8054 Skill")}<textarea className="agent-list-editor" value={skillsDraft} disabled={busy} onChange={event => setSkillsDraft(event.target.value)} spellCheck={false}/></label></>}
          </>}
          <div className="agent-settings-actions skill-save-actions"><button type="button" disabled={busy || Boolean(missing) || changedOrigin || !dirty} onClick={() => void save()}>{busy ? tr("\u5904\u7406\u4E2D\u2026") : creatingSkill ? tr("\u521B\u5EFA Skill") : tr("\u6309\u7248\u672C\u4FDD\u5B58")}</button>
            {skill && <button ref={deleteTrigger} type="button" disabled={busy || deletedOrigin} onClick={() => openDelete(skill)}>{tr("\u5220\u9664 Skill")}</button>}
          </div>
        </> : <p>{tr("\u9009\u62E9\u6307\u4EE4\u6587\u4EF6\u3001\u89D2\u8272\u6216 Skill \u67E5\u770B\u4E0E\u7F16\u8F91\u5B8C\u6574\u5185\u5BB9\uFF0C\u6216\u65B0\u589E Skill\u3002")}</p>}</div>
      </div>}
    </section>
    {deleteTarget && <dialog ref={deleteDialog} className="skill-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="skill-delete-title" aria-describedby="skill-delete-description" onCancel={event => { event.preventDefault(); cancelDelete(); }}>
      <LanguageSwitcher/><h3 id="skill-delete-title">{tr("\u786E\u8BA4\u5220\u9664 Skill")}</h3>
      <p id="skill-delete-description">{tr("\u5220\u9664\u300C")}{deleteTarget.name}{tr("\u300D\u540E\uFF0C\u540E\u7EED\u8F6E\u6B21\u5C06\u4E0D\u518D\u52A0\u8F7D\u5B83\u3002\u82E5\u5176\u4ED6 Skill \u5F15\u7528\u4E86\u5B83\uFF0C\u7CFB\u7EDF\u4F1A\u5217\u51FA\u4F9D\u8D56\u5E76\u963B\u6B62\u5220\u9664\u3002")}</p>
      <p>Skill ID <code>{deleteTarget.id}</code>{tr(" \u00B7 \u7248\u672C ")}<code title={deleteTarget.version}>V{shortResourceVersion(deleteTarget.version)}</code></p>
      {!!linkedRoles.length && <p>{tr("\u5C06\u4ECE\u8FD9\u4E9B\u5173\u8054\u89D2\u8272\u79FB\u9664\u6B64 Skill\uFF1A")}{linkedRoles.map(item => item.name).join("、")}</p>}
      {deleteError && <p className="agent-inline-error skill-delete-error" role="alert">{translateSystemText(deleteError)}</p>}
      <div className="agent-settings-actions">
        <button ref={cancelButton} type="button" aria-disabled={busy} onClick={cancelDelete}>{tr("\u53D6\u6D88")}</button>
        <button type="button" aria-disabled={busy} onClick={() => void deleteSkill()}>{busy ? tr("\u6B63\u5728\u5220\u9664\u2026") : tr("\u786E\u8BA4\u5220\u9664")}</button>
      </div>
    </dialog>}
  </div>;
}
