import { test } from "node:test";
import assert from "node:assert/strict";
import { Diagnostics, sanitize, validRequestId } from "../src/diagnostics.ts";
import { request, ApiError } from "../src/api.ts";

test("request IDs accept only bounded safe characters", () => {
  assert.equal(validRequestId("abc_1-2"), true);
  assert.equal(validRequestId("a".repeat(65)), false);
  assert.equal(validRequestId("a/b"), false);
});

test("sanitization removes URL queries, credentials and authorization values", () => {
  const result = sanitize("failed https://u:p@example.com/x?a=secret /api/tasks?key=private /callback?signature=hide-me Bearer abc.def token=hidden");
  assert.match(result, /https:\/\/example.com\/x/);
  assert.match(result, /\/api\/tasks/);
  assert.doesNotMatch(result, /secret|private|hide-me|u:p|abc\.def|hidden/);
});

test("reporter normalizes HTTP metadata into server contract", () => {
  const sent: unknown[] = [];
  const diagnostics = new Diagnostics((event) => { sent.push(event); });
  diagnostics.record({ event: "http.failed", message: "failed", method: "get\nInjection", status: 999, durationMs: -1 });
  assert.deepEqual(sent[0], { event: "http.failed", message: "failed" });
  diagnostics.record({ event: "http.failed", message: "again", method: "patch", status: 503, durationMs: 120.7 });
  assert.deepEqual(sent[1], { event: "http.failed", message: "again", method: "PATCH", status: 503, durationMs: 121 });
});

test("API diagnostic excludes response message while ApiError keeps valid business message", async () => {
  const original = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("diagnostics")) return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ error: { code: "BAD_INPUT", message: "Customer secret content" } }), { status: 400, headers: { "X-Request-ID": "abc-123" } });
  };
  try {
    await assert.rejects(request("/api/tasks"), (error: unknown) => error instanceof ApiError && error.message === "Customer secret content" && error.code === "BAD_INPUT" && error.requestId === "abc-123");
    const report = JSON.parse(String(calls.find((call) => call.url.includes("diagnostics"))?.init?.body));
    assert.equal(report.message, "接口请求失败: BAD_INPUT");
    assert.equal(report.requestId, "abc-123");
    assert.doesNotMatch(JSON.stringify(report), /Customer secret content/);
  } finally { globalThis.fetch = original; }
});

test("malformed API error fields fall back to safe strings", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("diagnostics")
    ? new Response(null, { status: 202 })
    : new Response(JSON.stringify({ error: { code: { x: 1 }, message: { text: "private" } } }), { status: 500 });
  try {
    await assert.rejects(request("/api/tasks"), (error: unknown) => error instanceof ApiError && error.code === "REQUEST_FAILED" && error.message === "请求失败，请稍后重试");
  } finally { globalThis.fetch = original; }
});

test("a rejected completion retains actionable scope diagnostics without reporting their payload", async () => {
  const original = globalThis.fetch;
  const reports: unknown[] = [];
  const details = {
    submission: "not_sent",
    currentStatus: "ready",
    requestedStatus: "not_checked",
    currentScopeHash: "reviewed-scope",
    requestedScopeHash: "changed-scope",
    changedFields: ["plan"],
    nextAction: "retry_status_only_or_review_changed_scope",
  };
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("diagnostics")) {
      reports.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 202 });
    }
    return new Response(JSON.stringify({ error: {
      code: "DELIVERY_SCOPE_CHANGED", message: "The requested plan invalidates its review.", details,
    } }), { status: 409, headers: { "X-Request-ID": "completion-scope-123" } });
  };
  try {
    await assert.rejects(request("/api/tasks/project/goal", { method: "POST" }), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, "DELIVERY_SCOPE_CHANGED");
      assert.equal(error.requestId, "completion-scope-123");
      assert.deepEqual(error.details, details);
      return true;
    });
    assert.equal(reports.length, 1);
    assert.doesNotMatch(JSON.stringify(reports), /reviewed-scope|changed-scope|nextAction|requestedStatus/);
  } finally { globalThis.fetch = original; }
});

test("invalid structured error details do not become recovery instructions", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("diagnostics")
    ? new Response(null, { status: 202 })
    : new Response(JSON.stringify({ error: { code: "BAD_INPUT", message: "Bad input", details: ["not an object"] } }), { status: 400 });
  try {
    await assert.rejects(request("/api/tasks"), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.details, undefined);
      return true;
    });
  } finally { globalThis.fetch = original; }
});

test("diagnostics bounds records and reports at most twenty events per minute", () => {
  let sent = 0;
  const diagnostics = new Diagnostics(() => { sent++; }, () => 0);
  for (let i = 0; i < 120; i++) diagnostics.record({ event: "browser.error", message: `error ${i}` });
  assert.equal(diagnostics.records().length, 100);
  assert.equal(sent, 20);
  assert.ok(diagnostics.recentCount() <= 100);
});

test("request sends a safe ID using Headers and preserves response ID", async () => {
  const original = globalThis.fetch;
  let outgoing: Headers | undefined;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("diagnostics")) return new Response(null, { status: 202 });
    outgoing = new Headers(init?.headers);
    return new Response(JSON.stringify({ error: { code: "BAD_INPUT", message: "Bad input" } }), { status: 400, headers: { "X-Request-ID": "server-456" } });
  };
  try {
    await assert.rejects(request("/api/tasks", { headers: new Headers({ "X-Request-ID": "unsafe/id", "X-Custom": "yes" }) }), (error: unknown) => error instanceof ApiError && error.requestId === "server-456");
    assert.match(outgoing!.get("X-Request-ID") ?? "", /^[A-Za-z0-9_-]{1,64}$/);
    assert.notEqual(outgoing!.get("X-Request-ID"), "unsafe/id");
    assert.equal(outgoing!.get("X-Custom"), "yes");
  } finally { globalThis.fetch = original; }
});

test("network failure reports the outgoing request ID", async () => {
  const original = globalThis.fetch;
  let outgoingId: string | null = null;
  let reported: unknown;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("diagnostics")) {
      reported = JSON.parse(String(init?.body));
      return new Response(null, { status: 202 });
    }
    outgoingId = new Headers(init?.headers).get("X-Request-ID");
    throw new TypeError("offline");
  };
  try {
    await assert.rejects(request("/api/tasks", { headers: [["X-Request-ID", "client-123"]] }), /offline/);
    assert.equal(outgoingId, "client-123");
    assert.equal((reported as { requestId?: string }).requestId, outgoingId);
  } finally { globalThis.fetch = original; }
});

test("diagnostics deduplicates repeated errors and sanitizes outgoing metadata", () => {
  const sent: unknown[] = [];
  const diagnostics = new Diagnostics((event) => { sent.push(event); }, () => 0);
  diagnostics.record({ event: "http.failed", message: "https://site/x?q=private", path: "/api/x?q=private", requestId: "bad/id", stack: "token=hidden" });
  diagnostics.record({ event: "http.failed", message: "https://site/x?q=private", path: "/api/x?q=private", requestId: "bad/id" });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { event: "http.failed", message: "https://site/x", path: "/api/x", stack: "token=[redacted]" });
});
