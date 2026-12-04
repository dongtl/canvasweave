import { test } from "node:test";
import assert from "node:assert/strict";
import { api } from "../src/api.ts";
import {getLocale,setLocale} from '../src/i18n.ts';
import {prepareChatAttempt} from '../src/chat-request.ts';

test('HTTP language follows the UI while a submitted chat preserves its captured locale and text',async()=>{
  const original=globalThis.fetch,old=getLocale(),calls=[];
  globalThis.fetch=async(path,init)=>{calls.push({path,language:new Headers(init?.headers).get('Accept-Language'),body:JSON.parse(init?.body as string)});return Response.json({run:{id:'run'}});};
  try {
    setLocale('en',{persist:false});
    const attempt=prepareChatAttempt(undefined,{message:'用户原文 / original',nodeIds:['exact-node']});
    setLocale('zh-CN',{persist:false});
    const {message,nodeIds,...options}=attempt.request;
    await api.chat('task',message,nodeIds??[],options);
    assert.equal(calls[0].language,'zh-CN');
    assert.deepEqual(calls[0].body,attempt.request);
    assert.equal(calls[0].body.locale,'en');
  } finally {globalThis.fetch=original;setLocale(old,{persist:false});}
});

test("删除任务使用独立 DELETE，上传消费素材与任务且不发起运行", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path, method: init?.method ?? "GET" });
    return Response.json(init?.method === "DELETE" ? { deleted: true, id: "task" } : { assets: [{ id: "asset" }], task: { id: "task" } });
  };
  try {
    assert.deepEqual(await api.deleteTask("task"), { deleted: true, id: "task" });
    const uploaded = await api.upload("task", [new File(["source"], "source.txt")]);
    assert.equal(uploaded.task.id, "task");
    assert.equal(uploaded.assets[0].id, "asset");
    assert.deepEqual(calls, [
      { path: "/api/tasks/task", method: "DELETE" },
      { path: "/api/tasks/task/uploads", method: "POST" },
    ]);
  } finally { globalThis.fetch = original; }
});

test("会话按序补取并通过专用接口停止运行", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path, method: init?.method ?? "GET" });
    return new Response(JSON.stringify({ events: [], run: { id: "run" } }));
  };
  try {
    assert.equal(typeof api.conversationEvents, "function");
    assert.equal(typeof api.cancelRun, "function");
    await api.conversationEvents("task", 12);
    await api.cancelRun("run");
    assert.deepEqual(calls, [
      { path: "/api/tasks/task/conversation-events?afterSequence=12&limit=500", method: "GET" },
      { path: "/api/runs/run/cancel", method: "POST" },
    ]);
  } finally { globalThis.fetch = original; }
});

test("新建任务不暗加图片数量或输出形式，执行接口传递范围", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ id: "task" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await api.create({ requirement: "自由组合" });
    await api.execute("task", "node", "input");
    await api.nodeDefinitions();
    assert.deepEqual(calls, [
      { path: "/api/tasks", body: { requirement: "自由组合" } },
      {
        path: "/api/tasks/task/runs",
        body: { operation: "execute", scope: "node", nodeId: "input" },
      },
      { path: "/api/node-definitions", body: undefined },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
