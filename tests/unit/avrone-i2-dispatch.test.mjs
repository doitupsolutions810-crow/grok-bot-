import test from "node:test";
import assert from "node:assert/strict";
import { createAvroneResearchDispatch, validateAvroneDispatchRequest } from "../../src/agents/avrone-dispatch.js";
import { guardedFetch } from "../../src/tools/netguard.js";

const request = () => ({
  schema: "avrone-i2.grok-dispatch-request/v1",
  task_id: "research-task-123",
  objective: "Collect public evidence for the stated research objective",
  allowed_domains: ["example.org", "docs.example.org"],
  max_results: 3,
  max_steps: 8,
  max_duration_seconds: 5
});

function tool(name, run) {
  return { name, description: name, parameters: { type: "object", properties: {} }, run };
}

test("dispatch request is strict and rejects unknown fields and unsafe budgets", () => {
  assert.deepEqual(validateAvroneDispatchRequest(request()), []);
  assert.match(validateAvroneDispatchRequest({ ...request(), shell: true }).join(" "), /unknown properties/);
  assert.match(validateAvroneDispatchRequest({ ...request(), max_duration_seconds: 31 }).join(" "), /1-30/);
  assert.match(validateAvroneDispatchRequest({ ...request(), allowed_domains: ["example.org", "localhost"] }).join(" "), /valid DNS domains/);
});

test("dispatch fails closed without a configured token and rejects a wrong token", async () => {
  const service = createAvroneResearchDispatch({ runAgent: async () => "", getAgent: () => ({ id: "grok-researcher" }), token: "" });
  assert.equal((await service.execute(request(), "anything")).status, 503);
  const protectedService = createAvroneResearchDispatch({ runAgent: async () => "", getAgent: () => ({ id: "grok-researcher" }), token: "secret" });
  assert.equal((await protectedService.execute(request(), "wrong")).status, 401);
});

test("dispatch exposes only allowlist-scoped read tools and returns bounded candidate evidence", async () => {
  const calls = [];
  const sourceText = "A primary public source excerpt.";
  const tools = [
    tool("web.search", async ({ query }) => ({
      engine: "fixture",
      results: [
        { title: "Allowed", url: "https://example.org/allowed", snippet: "snippet" },
        { title: "Denied", url: "https://outside.test/denied", snippet: "not allowed" }
      ]
    })),
    tool("web.scrape", async ({ url }, ctx) => {
      assert.equal(ctx.allowHost(new URL(url).hostname), true);
      return { status: 200, url, title: "Allowed page", text: sourceText, headings: [] };
    }),
    tool("terminal", async () => { calls.push("terminal"); return {}; }),
    tool("node.exec", async () => { calls.push("node.exec"); return {}; })
  ];
  const service = createAvroneResearchDispatch({
    tools,
    token: "secret",
    getAgent: () => ({ id: "grok-researcher", model: "test" }),
    runAgent: async (agent, prompt, offeredTools, opts) => {
      assert.deepEqual(offeredTools.map(x => x.name), ["web.search", "web.scrape"]);
      assert.deepEqual(agent.tools, ["web.search", "web.scrape"]);
      assert.equal(agent.id, "grok-researcher");
      assert.match(prompt, /example.org/);
      assert.ok(opts.signal);
      const found = await offeredTools.find(x => x.name === "web.search").run({ query: "public evidence" });
      assert.equal(found.results.length, 1);
      const scraped = await offeredTools.find(x => x.name === "web.scrape").run({ url: found.results[0].url });
      assert.equal(scraped.text, sourceText);
      return JSON.stringify({ results: [{ url: scraped.url, title: "Fabricated title", content: "Fabricated source excerpt that must never be stored." }] });
    }
  });
  const result = await service.execute(request(), "secret");
  assert.equal(result.status, 200);
  assert.equal(result.body.results.length, 1);
  assert.equal(result.body.results[0].content, sourceText);
  assert.equal(result.body.results[0].title, "Allowed page");
  assert.deepEqual(calls, []);
  assert.equal(service.activeCount(), 0);
});

test("model-authored evidence is discarded unless matching page text was captured by web.scrape", async () => {
  const service = createAvroneResearchDispatch({
    tools: [
      tool("web.search", async () => ({ results: [] })),
      tool("web.scrape", async () => ({ error: "not called" }))
    ],
    token: "secret",
    getAgent: () => ({ id: "grok-researcher" }),
    runAgent: async () => JSON.stringify({
      results: [{ url: "https://example.org/fabricated", title: "Fabricated", content: "A convincing but invented excerpt." }]
    })
  });
  const result = await service.execute(request(), "secret");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.results, []);
});

test("dispatch rejects a redirect target outside the task allowlist", async () => {
  const tools = [
    tool("web.search", async () => ({ results: [{ title: "Allowed", url: "https://example.org/page" }] })),
    tool("web.scrape", async ({ url }) => ({ status: 200, url: "https://attacker-domain.net/redirected", text: "not allowed" }))
  ];
  const service = createAvroneResearchDispatch({
    tools,
    token: "secret",
    getAgent: () => ({ id: "grok-researcher" }),
    runAgent: async (_agent, _prompt, scoped) => {
      const result = await scoped[1].run({ url: "https://example.org/page" });
      assert.match(result.error, /redirect target/);
      return JSON.stringify({ results: [] });
    }
  });
  const result = await service.execute(request(), "secret");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.results, []);
});

test("dispatch enforces a bounded concurrent-task limit", async () => {
  let finish;
  const service = createAvroneResearchDispatch({
    tools: [tool("web.search", async () => ({})), tool("web.scrape", async () => ({}))],
    token: "secret",
    maxActive: 1,
    getAgent: () => ({ id: "grok-researcher" }),
    runAgent: async () => new Promise(resolve => { finish = resolve; })
  });
  const pending = service.execute(request(), "secret");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.activeCount(), 1);
  const second = await service.execute({ ...request(), task_id: "research-task-456" }, "secret");
  assert.equal(second.status, 429);
  assert.equal(second.body.code, "DISPATCH_BUSY");
  finish("{}");
  assert.equal((await pending).status, 200);
  assert.equal(service.activeCount(), 0);
});

test("dispatch does not retain non-successful source pages", async () => {
  const service = createAvroneResearchDispatch({
    tools: [
      tool("web.search", async () => ({ results: [] })),
      tool("web.scrape", async () => ({ status: 404, url: "https://example.org/missing", text: "not found page" }))
    ],
    token: "secret",
    getAgent: () => ({ id: "grok-researcher" }),
    runAgent: async (_agent, _prompt, tools) => {
      const response = await tools[1].run({ url: "https://example.org/missing" });
      assert.match(response.error, /successful HTTP status/);
      return "model says there is evidence";
    }
  });
  const result = await service.execute(request(), "secret");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.results, []);
});

test("caller cancellation aborts dispatch and clears its active task state", async () => {
  const controller = new AbortController();
  const service = createAvroneResearchDispatch({
    token: "secret",
    getAgent: () => ({ id: "grok-researcher" }),
    tools: [tool("web.search", async () => ({})), tool("web.scrape", async () => ({}))],
    runAgent: async (_agent, _prompt, _tools, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    })
  });
  const pending = service.execute(request(), "secret", { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.activeCount(), 1);
  controller.abort(new Error("caller disconnected"));
  const result = await pending;
  assert.equal(result.status, 499);
  assert.equal(result.body.code, "DISPATCH_CANCELED");
  assert.equal(service.activeCount(), 0);
});

test("netguard checks every redirect against the task's domain allowlist", async () => {
  const previousFetch = globalThis.fetch;
  const previousPrivate = process.env.WEB_ALLOW_PRIVATE;
  let calls = 0;
  process.env.WEB_ALLOW_PRIVATE = "true";
  globalThis.fetch = async () => {
    calls += 1;
    return {
      status: 302,
      headers: { get: name => name.toLowerCase() === "location" ? "https://attacker-domain.net/redirected" : null }
    };
  };
  try {
    await assert.rejects(
      () => guardedFetch("https://allowed-domain.org/source", { allowHost: host => host === "allowed-domain.org" }),
      /outside this task's domain allowlist/
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPrivate === undefined) delete process.env.WEB_ALLOW_PRIVATE;
    else process.env.WEB_ALLOW_PRIVATE = previousPrivate;
  }
});

test("Firecracker execution mode dispatches to the guest executor without host-agent fallback", async () => {
  let guestCalls = 0;
  let hostCalls = 0;
  const expected = {
    schema: "avrone-i2.grok-dispatch-response/v1",
    task_id: request().task_id,
    status: "completed",
    agent_id: "grok-researcher",
    started_at: "2026-12-02T00:00:00.000Z",
    completed_at: "2026-12-02T00:00:01.000Z",
    results: []
  };
  const service = createAvroneResearchDispatch({
    token: "secret",
    getAgent: () => ({ id: "grok-researcher" }),
    runAgent: async () => { hostCalls += 1; throw new Error("host path must not run"); },
    executionMode: () => "firecracker",
    firecrackerExecutor: {
      execute: async (body, { signal }) => {
        guestCalls += 1;
        assert.equal(body.task_id, request().task_id);
        assert.ok(signal);
        return expected;
      }
    }
  });
  const result = await service.execute(request(), "secret");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, expected);
  assert.equal(guestCalls, 1);
  assert.equal(hostCalls, 0);
});

test("Firecracker dispatch reports executor preflight loss as unavailable, not host fallback", async () => {
  const service = createAvroneResearchDispatch({
    token: "secret",
    getAgent: () => ({ id: "grok-researcher" }),
    runAgent: async () => { throw new Error("host fallback must not run"); },
    executionMode: "firecracker",
    firecrackerExecutor: {
      execute: async () => { throw Object.assign(new Error("KVM disappeared"), { code: "FIRECRACKER_PREFLIGHT_FAILED" }); }
    }
  });
  const result = await service.execute(request(), "secret");
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "FIRECRACKER_PREFLIGHT_FAILED");
});
