import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createFirecrackerExecutor } from "../../src/agents/firecracker-executor.js";

const request = () => ({
  schema: "avrone-i2.grok-dispatch-request/v1",
  task_id: "research-firecracker-001",
  objective: "Collect public evidence about a documented software protocol",
  allowed_domains: ["example.org", "docs.example.org"],
  max_results: 3,
  max_steps: 8,
  max_duration_seconds: 10
});

function tool(name, run) {
  return { name, description: name, parameters: { type: "object", properties: {} }, run };
}

function brokerRequest(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = Buffer.alloc(0);
    socket.once("error", reject);
    socket.once("connect", () => socket.write(JSON.stringify(payload) + "\n"));
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      socket.end();
      try { resolve(JSON.parse(buffer.subarray(0, newline).toString("utf8"))); }
      catch (error) { reject(error); }
    });
  });
}

test("Firecracker executor brokers only allowlisted successful scraped evidence through a jailer-owned socket", {
  skip: typeof process.getuid !== "function" || typeof process.getgid !== "function"
}, async t => {
  const uid = process.getuid();
  const gid = process.getgid();
  const tmp = await mkdtemp(path.join(os.tmpdir(), "avrone-fc-broker-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  let scrapeCalls = 0;
  const tools = [
    tool("web.search", async () => ({
      engine: "fixture",
      results: [
        { title: "Allowed", url: "https://docs.example.org/page", snippet: "discovery only" },
        { title: "Disallowed", url: "https://example.org.attacker.test/page", snippet: "filtered" }
      ]
    })),
    tool("web.scrape", async ({ url }, ctx) => {
      scrapeCalls += 1;
      assert.equal(ctx.allowHost(new URL(url).hostname), true);
      return {
        status: 200,
        url,
        title: "Authoritative page",
        text: "Captured page text from the successful source response.",
        headings: ["Overview"]
      };
    })
  ];

  const executor = createFirecrackerExecutor({
    env: { AVRONE_I2_EXECUTION_MODE: "firecracker", AVRONE_I2_FIRECRACKER_ENABLED: "true" },
    tools,
    inspect: async () => ({
      ready: true,
      code: "FIRECRACKER_HOST_READY",
      uid,
      gid,
      assets: {}
    }),
    driver: {
      async run(_task, { broker, identity }) {
        const socketPath = path.join(tmp, "host-vsock-broker.sock_53");
        const close = await broker.listen(socketPath, identity);
        try {
          const info = await stat(socketPath);
          assert.equal(info.uid, uid);
          assert.equal(info.gid, gid);
          assert.equal(info.mode & 0o777, 0o600);

          const search = await brokerRequest(socketPath, {
            op: "web.search",
            args: { query: "AVRONE public evidence", limit: 8 }
          });
          assert.equal(search.results.length, 1);
          assert.equal(search.results[0].url, "https://docs.example.org/page");

          const denied = await brokerRequest(socketPath, {
            op: "web.scrape",
            args: { url: "https://example.org.attacker.test/page" }
          });
          assert.match(denied.error, /outside this task's HTTPS domain allowlist/);

          const scrape = await brokerRequest(socketPath, {
            op: "web.scrape",
            args: { url: "https://docs.example.org/page" }
          });
          assert.equal(scrape.status, 200);
          assert.equal(scrape.text, "Captured page text from the successful source response.");

          const rejectedOperation = await brokerRequest(socketPath, { op: "terminal.exec" });
          assert.match(rejectedOperation.error, /not allowed/);
        } finally {
          await close();
        }
      }
    }
  });

  const status = await executor.status();
  assert.equal(status.ready, true);
  assert.equal(status.active_mode, "firecracker");
  const result = await executor.execute(request());
  assert.equal(result.status, "completed");
  assert.equal(result.task_id, request().task_id);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, "Authoritative page");
  assert.equal(result.results[0].content, "Captured page text from the successful source response.");
  assert.equal(scrapeCalls, 1);
});

test("Firecracker executor rejects invalid task budgets before starting a guest", async () => {
  let driverCalls = 0;
  const executor = createFirecrackerExecutor({
    env: { AVRONE_I2_EXECUTION_MODE: "firecracker", AVRONE_I2_FIRECRACKER_ENABLED: "true" },
    tools: [
      tool("web.search", async () => ({ results: [] })),
      tool("web.scrape", async () => ({ status: 200, url: "https://example.org", text: "page" }))
    ],
    inspect: async () => ({ ready: true, uid: 10001, gid: 10001 }),
    driver: { run: async () => { driverCalls += 1; } }
  });
  await assert.rejects(() => executor.execute({ ...request(), max_steps: 501 }), /max_steps invalid/);
  assert.equal(driverCalls, 0);
});

test("Firecracker executor does not start when host preflight fails", async () => {
  let driverCalls = 0;
  const executor = createFirecrackerExecutor({
    env: { AVRONE_I2_EXECUTION_MODE: "firecracker", AVRONE_I2_FIRECRACKER_ENABLED: "true" },
    tools: [
      tool("web.search", async () => ({ results: [] })),
      tool("web.scrape", async () => ({ error: "not used" }))
    ],
    inspect: async () => ({ ready: false, code: "FIRECRACKER_KVM_REQUIRED", reason: "KVM is not available" }),
    driver: { run: async () => { driverCalls += 1; } }
  });
  await assert.rejects(
    () => executor.execute(request()),
    error => error.code === "FIRECRACKER_KVM_REQUIRED"
  );
  assert.equal(driverCalls, 0);
});
