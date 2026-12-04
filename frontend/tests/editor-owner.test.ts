import { test } from "node:test";
import assert from "node:assert/strict";
import { createEditorOwner } from "../src/editor-owner.ts";

test("目录重建后旧编辑器晚到的销毁不能清空新编辑器或它的选择监听", () => {
  const owner = createEditorOwner<object>();
  const oldEditor = {}, nextEditor = {};
  const released: string[] = [];
  owner.activate(oldEditor, { dispose: () => released.push("old") });
  owner.activate(nextEditor, { dispose: () => released.push("next") });
  owner.dispose(oldEditor);
  assert.equal(owner.current, nextEditor);
  assert.deepEqual(released, ["old"]);
  owner.dispose(nextEditor);
  assert.equal(owner.current, null);
  assert.deepEqual(released, ["old", "next"]);
  owner.dispose(nextEditor);
  assert.deepEqual(released, ["old", "next"]);
});

test("释放旧监听触发旧实例清理时仍保留新编辑器", () => {
  const owner = createEditorOwner<object>();
  const oldEditor = {}, nextEditor = {};
  let nextReleased = false;
  owner.activate(oldEditor, { dispose: () => owner.dispose(oldEditor) });
  owner.activate(nextEditor, { dispose: () => { nextReleased = true; } });
  assert.equal(owner.current, nextEditor);
  assert.equal(nextReleased, false);
});
