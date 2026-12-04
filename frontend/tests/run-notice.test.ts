import { test } from "node:test";
import assert from "node:assert/strict";
import { runNotice } from "../src/run-notice.ts";

const run = (id, status, operation = "execute", error) => ({ id, status, operation, error, createdAt: `2026-09-18T00:00:0${id}Z` });

test("同类更新运行出现后，旧失败明确标为历史并翻译旧通用错误", () => {
  const notice = runNotice([run("1", "failed", "execute", "Agent execution failed; check server logs"), run("2", "succeeded")]);
  assert.equal(notice.title, "此前的运行失败");
  assert.equal(notice.operation, "节点执行");
  assert.equal(notice.run.id, "1");
  assert.equal(notice.detail, "处理未完成，已保存内容仍然保留。");
});

test("其他类型运行成功不把本类型失败误判为已取代", () => {
  const notice = runNotice([run("1", "failed", "execute"), run("2", "succeeded", "chat")]);
  assert.equal(notice.title, "运行失败");
});

test("未知付费结果保持核实提示，堆栈不展示到对话中", () => {
  const notice = runNotice([run("1", "unknown", "generate", 'Traceback (most recent call last):\n  File "secret.py", line 2\nRuntimeError: nope')]);
  assert.match(notice.detail, /核实/);
  assert.doesNotMatch(notice.detail, /Traceback|secret.py/);
});

test("整图失败由NodeRun关联失败节点，提供中文原因和重跑入口资格", () => {
  const runs = [run("1", "failed")];
  const records = [{ id: "nr", runId: "1", nodeId: "image", status: "failed", error: "Image model rejected the request", startedAt: runs[0].createdAt }];
  const graph = { nodes: [{ id: "image", data: { label: "产品海报" } }], edges: [] };
  const notice = runNotice(runs, records, graph);
  assert.equal(notice.nodeId, "image");
  assert.equal(notice.nodeLabel, "产品海报");
  assert.equal(notice.canRetry, true);
  assert.match(notice.detail, /生图服务拒绝/);
  assert.match(notice.detail, /该历史记录未保存具体拒绝原因/);
  assert.doesNotMatch(notice.detail, /尺寸/);
  assert.equal(runNotice([...runs, run("2", "succeeded")], records, graph).canRetry, false);
});
