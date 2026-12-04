import { test } from "node:test";
import assert from "node:assert/strict";
import { api } from "../src/api.ts";
import { agentRoleLabel, agentStatusLabel, currentGoalTasks, deliveryPresentation, goalPlanText, goalStatusLabel, latestAcceptanceChanges, shortResourceVersion } from "../src/agent-collaboration.ts";
import type { AcceptanceContract, TaskEvent } from "../src/generated/contracts.ts";

test("目标卡显示最近实质更新中的数量和删除条件，略过后续纯绑定变更", () => {
  const original: AcceptanceContract = {
    schemaVersion: 1, revision: 1, sourceMessageIds: ["message-1"], bindings: [],
    items: [{ id: "hidden-item-id", description: "独立鲜花图", role: "final", mediaType: "image", expectedCount: 5,
      production: "independent", checks: [
        {id: "hidden-check-id", description: "每张图不得出现文字", kind: "visual"},
        {id: "format", description: "图片", kind: "structural", rule: "media_type"},
      ] }],
  };
  const revised = { ...original, revision: 2, sourceMessageIds: ["message-1", "message-2"],
    items: [{ ...original.items[0], expectedCount: 3, checks: original.items[0].checks.slice(1) }] };
  const bound = { ...revised, revision: 3, bindings: [{ itemId: "hidden-item-id", nodeId: "private-node-id", output: "images" }] };
  const event = (sequence: number, previous: AcceptanceContract, acceptance: AcceptanceContract, goalId = "goal"): TaskEvent =>
    ({id: String(sequence), taskId: "task", sequence, type: "goal.acceptance_updated", source: "api", goalId,
      data: {previous, acceptance}, createdAt: "2026-12-02"});
  const latest = latestAcceptanceChanges([
    event(1, original, revised), event(2, revised, bound), event(3, revised, original, "other-goal"),
  ], "goal");
  assert.deepEqual(latest, [
    "独立鲜花图的预期数量由 5 改为 3",
    "独立鲜花图移除条件「每张图不得出现文字」",
  ]);
  assert.deepEqual(latestAcceptanceChanges([event(2, revised, bound)], "goal"), []);
  assert.deepEqual(latestAcceptanceChanges([event(1, original, revised)], "other-goal"), []);
});

test("生成计数独立于交付结论，保留具体视觉失败与未满足要求", () => {
  const report = {
    goalId: "goal", acceptanceRevision: 1, scopeHash: "scope", requirementsHash: "epoch",
    status: "needs_adjustment", issues: [{ code: "VISUAL_CHECK_FAILED", message: "缺少一种鲜花", itemId: "bouquet" }],
    batches: [], requirements: [], items: [
      { id: "bouquet", description: "五种花束", status: "needs_adjustment", findings: [],
        outputs: [{ nodeId: "a", output: "images", assetId: "image-a", mimeType: "image/png" }],
        checks: [{ id: "compare", kind: "visual", description: "对照来源", verdict: "failed", findings: ["缺少百合"] }] },
      { id: "leaf", description: "叶子", status: "not_checked", findings: [],
        outputs: [{ nodeId: "b", output: "images", assetId: "image-b", mimeType: "image/png" }],
        checks: [{ id: "check", kind: "visual", description: "外观", verdict: "not_checked", findings: ["没有视觉能力"] }] },
    ],
  } as const;
  const summary = deliveryPresentation(report as never, "goal");
  assert.equal(summary?.generatedImages, 2);
  assert.equal(summary?.reviewLabel, "验收未通过 · 草稿");
  assert.deepEqual(summary?.items.map(item => [item.label, item.findings]), [
    ["未通过", ["缺少百合"]], ["未检查", ["没有视觉能力"]],
  ]);
  assert.deepEqual(summary?.issues, ["缺少一种鲜花"]);
  assert.equal(deliveryPresentation(report as never, "different goal"), undefined);
  assert.equal(deliveryPresentation({ ...report, status: "ready" } as never, "goal")?.reviewLabel, "已验收");
});

test("目标与专家进度按服务端状态显示，计划保留步骤顺序", () => {
  assert.equal(goalStatusLabel("waiting_run"), "等待执行");
  assert.equal(agentStatusLabel("waiting_dependencies"), "等待依赖");
  assert.equal(goalPlanText([{ title: "分析材料" }, { title: "制作画面" }]), "分析材料 → 制作画面");
  assert.equal(agentRoleLabel("visual"), "视觉分析");
  assert.equal(shortResourceVersion("abcdef0123456789"), "abcdef01");
  assert.deepEqual(currentGoalTasks({ goal: { id: "new" }, agentTasks: [{ id: "old", goalId: "old" }, { id: "new-task", goalId: "new" }] } as never).map(item => item.id), ["new-task"]);
});

test("团队控制与资源编辑调用公共 API 并传递版本", async () => {
  const original = globalThis.fetch;
  const calls: { path: string; method: string; body?: unknown }[] = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path: String(path), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ goal: null, agentTasks: [], entries: [], events: [], semanticRevision: 0, layoutRevision: 0, instructions: [], roles: [], skills: [] });
  };
  try {
    await api.agentWorkspace("task a");
    await api.stopGoal("task a");
    await api.controlAgentTask("task a", "expert/1", "steer", "请先检查原图");
    await api.agentResources();
    await api.saveAgentResources({ instructions: [{ name: "SOUL.md", content: "内容", version: "sha-old" }] });
    await api.saveAgentResources({ roles: [{ id: "research", name: "资料分析", description: "分析", instructions: "引用来源", tools: ["search_workspace"], skills: ["source-reading"], version: "sha-role" }] });
    await api.saveAgentResources({ skills: [{ id: "source-reading", name: "阅读", description: "资料阅读", content: "引用来源", files: [], enabled: true }] });
    await api.saveAgentResources({ skills: [{ id: "source-reading", name: "阅读", description: "资料阅读", content: "引用来源", files: [{ path: "references/checks.md", content: "按页核对" }], enabled: false, version: "sha-skill" }] });
    await api.saveAgentResources({ deleteSkills: [{ id: "source-reading", expectedVersion: "sha-disabled" }] });
    assert.deepEqual(calls, [
      { path: "/api/tasks/task%20a/workspace", method: "GET", body: undefined },
      { path: "/api/tasks/task%20a/goal/stop", method: "POST", body: undefined },
      { path: "/api/tasks/task%20a/agent-tasks/expert%2F1/control", method: "POST", body: { action: "steer", message: "请先检查原图" } },
      { path: "/api/agent-resources", method: "GET", body: undefined },
      { path: "/api/agent-resources", method: "PUT", body: { instructions: [{ name: "SOUL.md", content: "内容", version: "sha-old" }] } },
      { path: "/api/agent-resources", method: "PUT", body: { roles: [{ id: "research", name: "资料分析", description: "分析", instructions: "引用来源", tools: ["search_workspace"], skills: ["source-reading"], version: "sha-role" }] } },
      { path: "/api/agent-resources", method: "PUT", body: { skills: [{ id: "source-reading", name: "阅读", description: "资料阅读", content: "引用来源", files: [], enabled: true }] } },
      { path: "/api/agent-resources", method: "PUT", body: { skills: [{ id: "source-reading", name: "阅读", description: "资料阅读", content: "引用来源", files: [{ path: "references/checks.md", content: "按页核对" }], enabled: false, version: "sha-skill" }] } },
      { path: "/api/agent-resources", method: "PUT", body: { deleteSkills: [{ id: "source-reading", expectedVersion: "sha-disabled" }] } },
    ]);
  } finally { globalThis.fetch = original; }
});
