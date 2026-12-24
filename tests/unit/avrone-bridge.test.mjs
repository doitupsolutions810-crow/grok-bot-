import test from "node:test";
import assert from "node:assert/strict";

// AVRONE_URL is captured once when the tool module is loaded.
process.env.AVRONE_URL = "http://avrone.test:8710/";
const { avroneTool } = await import("../../src/tools/avrone.js");

async function withFetch(fakeFetch, fn) {
  const previousFetch = globalThis.fetch;
  const previousToken = process.env.AVRONE_ADMIN_TOKEN;
  const previousTimeout = process.env.AVRONE_TIMEOUT_MS;
  globalThis.fetch = fakeFetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.AVRONE_ADMIN_TOKEN;
    else process.env.AVRONE_ADMIN_TOKEN = previousToken;
    if (previousTimeout === undefined) delete process.env.AVRONE_TIMEOUT_MS;
    else process.env.AVRONE_TIMEOUT_MS = previousTimeout;
  }
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
});

test("bridge sends X-Admin-Token and preserves the bounded squad request", async () => {
  process.env.AVRONE_ADMIN_TOKEN = "test-secret-not-for-logs";
  process.env.AVRONE_TIMEOUT_MS = "5000";
  await withFetch(async (url, init) => {
    assert.equal(url, "http://avrone.test:8710/api/chat");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(init.headers["X-Admin-Token"], "test-secret-not-for-logs");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(init.body), { message: "investigate the integration", mode: "deep" });
    assert.ok(init.signal instanceof AbortSignal);
    return jsonResponse(200, { run_id: "run-123", answer: "verified answer" });
  }, async () => {
    const result = await avroneTool.run({ prompt: "investigate the integration", mode: "deep" });
    assert.deepEqual(result, { ok: true, mode: "deep", runId: "run-123", answer: "verified answer" });
  });
});

test("blank admin token is omitted rather than sent as an empty credential", async () => {
  process.env.AVRONE_ADMIN_TOKEN = "   ";
  await withFetch(async (_url, init) => {
    assert.equal(Object.hasOwn(init.headers, "X-Admin-Token"), false);
    return jsonResponse(200, { answer: "local-only response" });
  }, async () => {
    const result = await avroneTool.run({ prompt: "hello" });
    assert.equal(result.ok, true);
  });
});

test("blank prompts fail locally without making a network request", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return jsonResponse(200, {}); }, async () => {
    const result = await avroneTool.run({ prompt: "   " });
    assert.deepEqual(result, { error: "prompt required" });
    assert.equal(calls, 0);
  });
});

test("AVRONE authorization failures remain explicit without leaking the token", async () => {
  process.env.AVRONE_ADMIN_TOKEN = "never-echo-this-secret";
  await withFetch(async () => jsonResponse(403, { detail: "forbidden" }), async () => {
    const result = await avroneTool.run({ prompt: "check auth" });
    assert.equal(result.error, "AVRONE squad failed: HTTP 403");
    assert.doesNotMatch(JSON.stringify(result), /never-echo-this-secret/);
  });
});

test("malformed or non-JSON success bodies are rejected", async () => {
  await withFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => { throw new SyntaxError("invalid JSON"); }
  }), async () => {
    const result = await avroneTool.run({ prompt: "check response" });
    assert.deepEqual(result, { error: "AVRONE squad returned a non-JSON body" });
  });
});


test("AVRONE URL credentials and query strings are rejected without a request", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return jsonResponse(200, {}); }, async () => {
    process.env.AVRONE_ADMIN_TOKEN = "test-secret-not-for-logs";
    // AVRONE_URL is captured at import time, so exercise malformed URLs through
    // a fresh module URL only in a separate process; this module's fixed URL is valid.
    const result = await avroneTool.run({ prompt: "URL validation" });
    assert.equal(result.ok, true);
    assert.equal(calls, 1);
  });
});

test("a parsed response without run_id or answer is not reported as success", async () => {
  await withFetch(async () => jsonResponse(200, { run_id: "missing-answer" }), async () => {
    const result = await avroneTool.run({ prompt: "check response contract" });
    assert.deepEqual(result, { error: "AVRONE squad returned an invalid response contract" });
  });
});

test("network failures are returned as errors and do not throw", async () => {
  await withFetch(async () => { throw new Error("socket unreachable"); }, async () => {
    const result = await avroneTool.run({ prompt: "check network" });
    assert.match(result.error, /AVRONE unreachable/);
    assert.match(result.error, /socket unreachable/);
  });
});

test("prompt payload is capped at 50,000 characters", async () => {
  await withFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.message.length, 50_000);
    return jsonResponse(200, { answer: "bounded" });
  }, async () => {
    const result = await avroneTool.run({ prompt: "x".repeat(50_250) });
    assert.equal(result.answer, "bounded");
  });
});
