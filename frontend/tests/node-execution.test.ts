import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeExecution } from "../src/node-execution.ts";

const graph = { nodes: ["input", "image", "output"].map(id => ({ id })), edges: [
  { sourceNodeID: "input", targetNodeID: "image" }, { sourceNodeID: "image", targetNodeID: "output" },
] };
const failed = { id: "nr1", nodeId: "image", runId: "old", status: "failed", startedAt: "2026-09-18T00:00:00Z", error: "Image model rejected the request" };

test("节点重跑排队时，卡片显示新状态并把旧失败标为历史", () => {
  const state = nodeExecution("image", graph, [failed], [{ id: "new", operation: "execute", nodeId: "image", scope: "node", status: "queued", createdAt: "2026-09-18T00:01:00Z" }]);
  assert.equal(state.status, "queued");
  assert.equal(state.historical, true);
  assert.equal(state.record, failed);
  assert.equal(state.canRun, false);
});

test("下游执行涵盖当前节点，其他节点单独执行不盖掉其失败", () => {
  const run = { id: "new", operation: "execute", nodeId: "input", scope: "downstream", status: "running", createdAt: "2026-09-18T00:01:00Z" };
  assert.equal(nodeExecution("image", graph, [failed], [run]).status, "waiting");
  assert.equal(nodeExecution("image", graph, [failed], [{ ...run, scope: "node" }]).status, "failed");
});

test("节点已完成而整图仍执行下游时，保留已完成状态；未知结果禁重跑", () => {
  const running = { id: "new", operation: "execute", scope: "all", status: "running", createdAt: "2026-09-18T00:01:00Z" };
  const done = { ...failed, runId: "new", status: "succeeded", startedAt: "2026-09-18T00:01:01Z" };
  assert.equal(nodeExecution("image", graph, [done], [running]).status, "succeeded");
  assert.equal(nodeExecution("image", graph, [{ ...failed, status: "unknown" }], []).canRun, false);
});
