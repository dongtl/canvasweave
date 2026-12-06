import { test } from "node:test";
import assert from "node:assert/strict";
import * as conversation from "../src/conversation.ts";

const event = (id, sequence, type, extra = {}) => ({ id, taskId: "a", runId: "r1", sequence, type, createdAt: "2026-09-17T01:00:00Z", ...extra });
const run = { id: "r1", taskId: "a", operation: "chat", status: "running", createdAt: "2026-09-17T01:00:00Z", updatedAt: "2026-09-17T01:00:02Z", inputRevision: 1 };

test("完成前的长说明保存在可展开的过程记录中，后续状态不替换或并入最终回复", () => {
  const label = "Before completion was confirmed (assistant note)";
  const events = [
    event("first", 1, "status", { toolName: "delivery.pre_completion_note", text: label + "\nThe saved blue " }),
    event("second", 2, "status", { toolName: "delivery.pre_completion_note", text: label + "\nvariant is ready for closure." }),
    event("final", 3, "text.delta", { text: "The goal is marked complete." }),
    event("end", 4, "status", { text: "Reply complete" }),
  ];
  const [turn] = conversation.conversationProgress(events, [], [{...run,status:"succeeded"}]);
  assert.deepEqual(turn.preCompletionNote, {label, text:"The saved blue variant is ready for closure."});
  assert.equal(turn.text, "The goal is marked complete.");
  assert.equal(turn.statusText, "Reply complete");
});

test("专家文本和工具过程留在团队记录，主对话只显示协调者 chat/resume", () => {
  const runs = [run, { ...run, id: "expert", operation: "delegate", agentTaskId: "member" }, { ...run, id: "follow", operation: "resume" }];
  const events = [event("e1", 1, "text.delta", { runId: "expert", text: '{"summary":"专家结果"}' }), event("e2", 2, "tool.started", { runId: "expert", toolName: "view_workspace_image" }), event("e3", 3, "text.delta", { runId: "follow", text: "已收到结果" })];
  const messages = [{ id: "expert-message", role: "assistant", text: '{"summary":"专家结果"}', refs: [], runId: "expert", createdAt: run.createdAt }, { id: "follow-message", role: "assistant", text: "已收到结果", refs: [], runId: "follow", createdAt: run.createdAt }];
  const all = conversation.conversationProgress(events, messages, runs);
  assert.equal(all.find(item => item.runId === "expert")?.tools.length, 1);
  const coordinator = conversation.coordinatorConversation(messages, all, runs);
  assert.deepEqual(coordinator.messages.map(item => item.id), ["follow-message"]);
  assert.deepEqual(coordinator.progress.map(item => item.runId), ["follow"]);
});

test("恢复与实时增量按事件去重并隔离任务，按运行累计文本", () => {
  assert.equal(typeof conversation.mergeConversationEvents, "function");
  const events = conversation.mergeConversationEvents("a", [event("2", 2, "text.delta", { text: "好" })], [event("1", 1, "text.delta", { text: "你" }), event("2", 2, "text.delta", { text: "好" }), event("x", 3, "text.delta", { text: "串任务", taskId: "b" }), event("3", 3, "text.delta", { text: "第二轮", runId: "r2" })]);
  const groups = conversation.conversationProgress(events, [], [run]);
  assert.deepEqual(groups.map(item => [item.runId, item.text]), [["r1", "你好"], ["r2", "第二轮"]]);
});

test("终态消息替代同run的流式文本，兼容无runId的历史终态", () => {
  assert.equal(typeof conversation.conversationProgress, "function");
  const events = [event("1", 1, "text.delta", { text: "你好" })];
  const message = { id: "m", role: "assistant", text: "你好", refs: [], createdAt: "2026-09-17T01:00:02Z" };
  assert.equal(conversation.conversationProgress(events, [{ ...message, runId: "r1", text: "最终回复" }], [run])[0].text, "");
  assert.equal(conversation.conversationProgress(events, [message], [{ ...run, status: "succeeded" }])[0].text, "");
  assert.equal(conversation.conversationProgress(events, [{ ...message, createdAt: "2026-09-16T01:00:00Z" }], [run])[0].text, "你好");
});

test("历史和重复定位不移动画布，新的当前任务定位可以生效", () => {
  assert.equal(typeof conversation.newCanvasFocus, "function");
  const focus = event("f", 1, "canvas.focus", { nodeIds: ["n1", "n2"] });
  assert.equal(conversation.newCanvasFocus("a", [], focus, "history"), undefined);
  assert.equal(conversation.newCanvasFocus("a", [focus], focus, "live"), undefined);
  assert.equal(conversation.newCanvasFocus("b", [], focus, "live"), undefined);
  assert.deepEqual(conversation.newCanvasFocus("a", [], focus, "live"), ["n1", "n2"]);
});

test("工具失败保留明确状态，重复同名工具按开始顺序结算", () => {
  assert.equal(typeof conversation.conversationProgress, "function");
  const events = [event("a", 1, "tool.started", { toolName: "edit" }), event("b", 2, "tool.completed", { toolName: "edit" }), event("c", 3, "tool.started", { toolName: "edit" }), event("d", 4, "tool.failed", { toolName: "edit", text: "版本冲突" })];
  assert.deepEqual(conversation.conversationProgress(events, [], [run])[0].tools.map(tool => [tool.status, tool.text]), [["completed", undefined], ["failed", "版本冲突"]]);
});

test("排队时交错到达的两轮消息和工具过程仍各自归组", () => {
  assert.equal(typeof conversation.conversationTimeline, "function");
  const message = (id, role, runId, second) => ({ id, role, runId, text: id, refs: [], createdAt: `2026-09-17T01:00:0${second}Z` });
  const messages = [message("user1", "user", "r1", 0), message("user2", "user", "r2", 1), message("answer1", "assistant", "r1", 3), message("answer2", "assistant", "r2", 4)];
  const events = [event("e1", 1, "tool.started", { toolName: "get_latest_task" }), event("e2", 2, "tool.started", { toolName: "bind_input", runId: "r2" })];
  const progress = conversation.conversationProgress(events, messages, [run]);
  const timeline = conversation.conversationTimeline(messages, progress);
  assert.deepEqual(timeline.map(item => item.kind === "message" ? item.message.id : `progress:${item.progress.runId}`), ["user1", "progress:r1", "answer1", "user2", "progress:r2", "answer2"]);
});

test("旧消息保持原序且兼容过程定位到没有runId的最终回复之前", () => {
  assert.equal(typeof conversation.conversationTimeline, "function");
  const messages = [
    { id: "legacy-user", role: "user", text: "你好", refs: [], createdAt: "2026-09-17T01:00:00Z" },
    { id: "legacy-answer", role: "assistant", text: "你好", refs: [], createdAt: "2026-09-17T01:00:02Z" },
    { id: "new-user", role: "user", text: "第二轮", runId: "r2", refs: [], createdAt: "2026-09-17T01:00:03Z" },
  ];
  const events = [event("t", 1, "tool.completed", { toolName: "get_latest_task" }), event("d", 2, "text.delta", { text: "你好" })];
  const progress = conversation.conversationProgress(events, messages, [{ ...run, status: "succeeded" }]);
  assert.deepEqual(conversation.conversationTimeline(messages, progress).map(item => item.kind === "message" ? item.message.id : `progress:${item.progress.runId}`), ["legacy-user", "progress:r1", "legacy-answer", "new-user"]);
  assert.equal(progress[0].text, "");
});

test("未匹配消息的运行过程按发生时间插入而不附到末尾", () => {
  assert.equal(typeof conversation.conversationTimeline, "function");
  const messages = [{ id: "later", role: "system", text: "较晚记录", refs: [], createdAt: "2026-09-17T01:00:05Z" }];
  const progress = conversation.conversationProgress([event("t", 1, "tool.started", { toolName: "get_node" })], messages, [run]);
  assert.deepEqual(conversation.conversationTimeline(messages, progress).map(item => item.kind), ["progress", "message"]);
});

test("业务工具显示简短中文，未知工具保留原名", () => {
  assert.equal(typeof conversation.toolLabel, "function");
  assert.equal(conversation.toolLabel("list_node_definitions"), "查询节点目录");
  assert.equal(conversation.toolLabel("bind_input"), "绑定节点输入");
  assert.equal(conversation.toolLabel("run_nodes"), "提交节点运行");
  assert.equal(conversation.toolLabel("canvas_focus"), "定位画布节点");
  assert.equal(conversation.toolLabel("custom_tool_v2"), "custom_tool_v2");
});

test("Skill 读取证据在后续状态与最终回复之后仍按轮次保留", () => {
  const events = [
    event("read1", 1, "status", { toolName: "skill.read", text: "已读取 Skill：source-reading · 版本abc\n文件：SKILL.md · 范围0–200" }),
    event("next", 2, "status", { text: "正在整理结论" }),
    event("read2", 3, "status", { toolName: "skill.read", text: "已读取 Skill：source-reading · 版本abc\n文件：references/checks.md · 范围0–50" }),
    event("other", 4, "status", { runId: "r2", toolName: "skill.read", text: "另一轮读取" }),
  ];
  const messages = [{ id: "final", role: "assistant", runId: "r1", text: "已完成", refs: [], createdAt: "2026-09-17T01:00:04Z" }];
  const progress = conversation.conversationProgress(events, messages, [{ ...run, status: "succeeded" }]);
  assert.deepEqual(progress[0].skillReads, [
    { id: "read1", text: "已读取 Skill：source-reading · 版本abc\n文件：SKILL.md · 范围0–200" },
    { id: "read2", text: "已读取 Skill：source-reading · 版本abc\n文件：references/checks.md · 范围0–50" },
  ]);
  assert.equal(progress[0].statusText, "正在整理结论");
  assert.equal(progress[0].finalMessageId, "final");
  assert.deepEqual(progress[1].skillReads, [{ id: "other", text: "另一轮读取" }]);
  assert.equal(conversation.toolLabel("list_skill_resources"), "查找 Skill");
  assert.equal(conversation.toolLabel("read_skill_resource"), "读取 Skill 文件");
  assert.equal(conversation.toolLabel("save_reusable_skill"), "保存 Skill");
  assert.equal(conversation.toolLabel("delete_reusable_skill"), "删除 Skill");
});

test("没有结束事件的运行仍按服务端终态显示，保留原始过程证据", () => {
  assert.equal(typeof conversation.conversationStatusText, "function");
  const events = [
    event("working", 1, "status", { text: "正在处理" }),
    event("start", 2, "tool.started", { toolName: "update_task_goal", toolCallId: "call-1" }),
    event("failure", 3, "tool.failed", { toolName: "update_task_goal", toolCallId: "call-1", text: "未能更新" }),
  ];
  for (const [status, expected] of [
    ["unknown", "本轮结果待核实，请查看任务记录和已有成果。"],
    ["failed", "本轮处理未完成，请查看任务记录。"],
    ["interrupted", "本轮处理已停止"],
    ["succeeded", "本轮处理已结束"],
  ]) {
    const [progress] = conversation.conversationProgress(events, [], [{ ...run, status }]);
    assert.equal(conversation.conversationStatusText(progress), expected);
    assert.equal(progress.statusText, "正在处理");
    assert.equal(progress.tools[0].status, "failed");
    assert.equal(progress.tools[0].text, "未能更新");
  }
});

test("实时进度只在运行中沿用，排队和缺失运行记录不冒充处理中", () => {
  assert.equal(typeof conversation.conversationStatusText, "function");
  const events = [event("working", 1, "status", { text: "正在审阅本批已生成图片。" })];
  const progressFor = runs => conversation.conversationProgress(events, [], runs)[0];
  assert.equal(conversation.conversationStatusText(progressFor([run])), "正在审阅本批已生成图片。");
  assert.equal(conversation.conversationStatusText(progressFor([{ ...run, status: "queued" }])), "等待执行");
  assert.equal(conversation.conversationStatusText(progressFor([])), "该轮运行状态暂不可用，请查看任务记录核实。");
});
