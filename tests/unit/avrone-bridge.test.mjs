import { test } from "node:test";
import assert from "node:assert/strict";

const previousUrl = process.env.AVRONE_URL;
const previousToken = process.env.AVRONE_BRIDGE_TOKEN;
const previousFetch = globalThis.fetch;

function restore() {
  if (previousUrl === undefined) delete process.env.AVRONE_URL;
  else process.env.AVRONE_URL = previousUrl;
  if (previousToken === undefined) delete process.env.AVRONE_BRIDGE_TOKEN;
  else process.env.AVRONE_BRIDGE_TOKEN = previousToken;
  globalThis.fetch = previousFetch;
}

test("Avrone bridge refuses remote delegation when its scoped token is missing", async () => {
  try {
    process.env.AVRONE_URL = "http://avrone.test";
    delete process.env.AVRONE_BRIDGE_TOKEN;
    let fetched = false;
    globalThis.fetch = async () => { fetched = true; throw new Error("must not fetch"); };
    const { avroneTool } = await import("../../src/tools/avrone.js?missing-bridge-token");
    const result = await avroneTool.run({ prompt: "run a safe task" });
    assert.match(result.error, /AVRONE_BRIDGE_TOKEN must be configured/);
    assert.equal(fetched, false);
    assert.doesNotMatch(JSON.stringify(result), /avrone\.test/);
  } finally {
    restore();
  }
});

test("Avrone bridge forwards only the dedicated chat credential and task payload", async () => {
  try {
    const token = "bridge-secret-32-bytes-long";
    process.env.AVRONE_URL = "http://avrone.test/";
    process.env.AVRONE_BRIDGE_TOKEN = token;
    let captured;
    globalThis.fetch = async (url, options) => {
      captured = { url, options };
      return {
        ok: true,
        status: 200,
        json: async () => ({ run_id: "run-123", answer: "completed" })
      };
    };
    const { avroneTool } = await import("../../src/tools/avrone.js?valid-bridge-token");
    const result = await avroneTool.run({ prompt: "  investigate the test  ", mode: "deep" });
    assert.equal(captured.url, "http://avrone.test/api/chat");
    assert.equal(captured.options.method, "POST");
    assert.equal(captured.options.headers["X-Avrone-Bridge-Token"], token);
    assert.equal(captured.options.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(captured.options.body), {
      message: "investigate the test",
      mode: "deep"
    });
    assert.deepEqual(result, { ok: true, mode: "deep", runId: "run-123", answer: "completed" });
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  } finally {
    restore();
  }
});

test("Avrone bridge does not leak credential or response body on authorization failure", async () => {
  try {
    const token = "bridge-secret-32-bytes-long";
    process.env.AVRONE_URL = "http://avrone.test";
    process.env.AVRONE_BRIDGE_TOKEN = token;
    globalThis.fetch = async (_url, options) => {
      assert.equal(options.headers["X-Avrone-Bridge-Token"], token);
      return { ok: false, status: 403, text: async () => token };
    };
    const { avroneTool } = await import("../../src/tools/avrone.js?bridge-http-failure");
    const result = await avroneTool.run({ prompt: "test auth" });
    assert.deepEqual(result, { error: "AVRONE squad failed: HTTP 403" });
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  } finally {
    restore();
  }
});
