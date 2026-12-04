import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSkillChange, createSkillDraft, skillDraftChanged } from "../src/skill-editor.ts";

test("新增 Skill 默认无附件且不携带旧版本，编辑保留附件与版本", () => {
  const draft = { ...createSkillDraft(), id: "source-reading", name: "资料阅读", description: "按来源读取资料", content: "# 阅读\n引用来源" };
  assert.deepEqual(buildSkillChange(draft), { id: "source-reading", name: "资料阅读", description: "按来源读取资料", content: "# 阅读\n引用来源", files: [], enabled: true });
  const saved = { ...buildSkillChange(draft), version: "v1", files: [{ path: "references/checks.md", content: "逐页核对" }] };
  const next = createSkillDraft(saved);
  next.files[0].content = "新版检查";
  assert.equal(saved.files[0].content, "逐页核对");
  assert.equal(buildSkillChange(next, saved).version, "v1");
  assert.equal(skillDraftChanged(next, saved), true);
  assert.equal(skillDraftChanged(createSkillDraft(saved), saved), false);
});

test("缺少旧附件字段的 Skill 可编辑和停用", () => {
  const saved = { id: "legacy", name: "旧技能", description: "旧描述", content: "旧正文", version: "old" };
  const draft = createSkillDraft(saved);
  assert.deepEqual(draft.files, []);
  assert.equal(draft.enabled, true);
  draft.enabled = false;
  assert.equal(buildSkillChange(draft, saved).enabled, false);
});

test("Skill 创建与附件编辑拒绝不合法ID、空内容、重复路径和越界路径", () => {
  const good = { ...createSkillDraft(), id: "reading", name: "阅读", description: "阅读资料", content: "引用来源" };
  assert.throws(() => buildSkillChange({ ...good, id: "../bad" }), /ID/);
  assert.throws(() => buildSkillChange({ ...good, content: "  " }), /正文/);
  for (const path of ["../escape.md", "/absolute.md", "ref\\file.md", "SKILL.md", "a//b", "C:/file.md"]) {
    assert.throws(() => buildSkillChange({ ...good, files: [{ path, content: "x" }] }), /路径/);
  }
  assert.throws(() => buildSkillChange({ ...good, files: [{ path: "ref.md", content: "a" }, { path: "ref.md", content: "b" }] }), /重复/);
});
