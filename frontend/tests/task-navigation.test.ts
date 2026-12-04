import { test } from "node:test";
import assert from "node:assert/strict";
import { taskFromUrl, taskUrl } from "../src/task-navigation.ts";

test("任务 URL 可刷新还原并保留无关 query/hash", () => {
  const original = "https://example.invalid/workbench?view=canvas#notes";
  const selected = taskUrl(original, "task/中文 ?");
  assert.equal(taskFromUrl(selected), "task/中文 ?");
  assert.equal(new URL(selected).searchParams.get("view"), "canvas");
  assert.equal(new URL(selected).hash, "#notes");
  assert.equal(taskUrl(selected, null), original);
});

test("列表与空任务参数不恢复成一个不存在的任务", () => {
  assert.equal(taskFromUrl("https://example.invalid/"), null);
  assert.equal(taskFromUrl("https://example.invalid/?task="), null);
  assert.equal(new URL(taskUrl("https://example.invalid/?task=old", "new")).searchParams.getAll("task").length, 1);
});
