import {t as tr,getLocale} from './i18n.ts';
import type { AgentResourceChanges, VersionedSkill } from "./agent-collaboration.ts";
export interface SkillDraft {
    id: string;
    name: string;
    description: string;
    content: string;
    enabled: boolean;
    files: {
        path: string;
        content: string;
    }[];
}
type EditableSkill = Omit<VersionedSkill, "files"> & {
    files?: VersionedSkill["files"];
};
export function createSkillDraft(skill?: EditableSkill): SkillDraft {
    return {
        id: skill?.id ?? "", name: skill?.name ?? "", description: skill?.description ?? "",
        content: skill?.content ?? "", enabled: skill?.enabled !== false,
        files: (skill?.files ?? []).map(file => ({ ...file })),
    };
}
export function buildSkillChange(draft: SkillDraft, original?: EditableSkill): NonNullable<AgentResourceChanges["skills"]>[number] {
    const id = original?.id ?? draft.id.trim();
    if (!original && (id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)))
        throw new Error(tr("Skill ID \u8BF7\u4F7F\u7528 1\u201364 \u4F4D\u5C0F\u5199\u5B57\u6BCD\u3001\u6570\u5B57\u4E0E\u8FDE\u5B57\u7B26\u3002"));
    const name = draft.name.trim(), description = draft.description.trim();
    if (!name || name.length > 200)
        throw new Error(tr("\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A\uFF0C\u4E14\u4E0D\u80FD\u8D85\u8FC7 200 \u5B57\u3002"));
    if (!description || description.length > 4000)
        throw new Error(tr("\u9002\u7528\u8BF4\u660E\u4E0D\u80FD\u4E3A\u7A7A\uFF0C\u4E14\u4E0D\u80FD\u8D85\u8FC7 4000 \u5B57\u3002"));
    if (!draft.content.trim() || draft.content.length > 500000)
        throw new Error(tr("Skill \u6B63\u6587\u4E0D\u80FD\u4E3A\u7A7A\uFF0C\u4E14\u4E0D\u80FD\u8D85\u8FC7 500000 \u5B57\u3002"));
    if (draft.files.length > 100)
        throw new Error(tr("\u9644\u4EF6\u4E0D\u80FD\u8D85\u8FC7 100 \u4E2A\u3002"));
    const paths = new Set<string>();
    const files = draft.files.map(file => {
        const path = file.path.trim();
        if (!path || /[\\:\0]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..") || path === "SKILL.md")
            throw new Error(tr("\u9644\u4EF6\u8DEF\u5F84\u5FC5\u987B\u662F\u76F8\u5BF9\u8DEF\u5F84\uFF0C\u4E0D\u80FD\u8D8A\u754C\u6216\u4F7F\u7528 SKILL.md\u3002"));
        if (paths.has(path))
            throw new Error(tr("\u9644\u4EF6\u8DEF\u5F84\u91CD\u590D\uFF1A{value0}", { value0: path }));
        if (file.content.length > 500000)
            throw new Error(tr("\u9644\u4EF6\u5185\u5BB9\u8FC7\u957F\uFF1A{value0}", { value0: path }));
        paths.add(path);
        return { path, content: file.content };
    });
    return { id, name, description, content: draft.content, enabled: draft.enabled, files, ...(original ? { version: original.version } : {}) };
}
export function skillDraftChanged(draft: SkillDraft, original?: EditableSkill): boolean {
    return JSON.stringify(draft) !== JSON.stringify(createSkillDraft(original));
}
