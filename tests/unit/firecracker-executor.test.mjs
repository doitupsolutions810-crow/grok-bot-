import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  buildFirecrackerConfig,
  buildJailerArgs,
  createFirecrackerExecutor,
  createFirecrackerIdentityAllocator,
  inspectFirecrackerHost,
  connectFirecrackerGuestChannel
} from "../../src/agents/firecracker-executor.js";
import { getResearchExecutionStatus } from "../../src/agents/research-isolation.js";

const task = () => ({
  schema: "avrone-i2.grok-dispatch-request/v1",
  task_id: "firecracker-test-001",
  objective: "Collect public evidence to validate the isolated guest broker",
  allowed_domains: ["example.org"],
  max_results: 3,
  max_steps: 8,
  max_duration_seconds: 12
});

function socketRequest(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("test broker request timed out"));
    }, 3000);
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index >= 0) {
        clearTimeout(timeout);
        socket.end();
        try { resolve(JSON.parse(buffer.slice(0, index))); }
        catch (error) { reject(error); }
      }
    });
    socket.once("error", error => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

test("Firecracker identity allocator leases unique UID/GID pairs and releases them idempotently", () => {
  const allocate = createFirecrackerIdentityAllocator(2);
  const first = allocate(100_000, 100_000, "task-a");
  const second = allocate(100_000, 100_000, "task-b");
  assert.notEqual(first.uid, second.uid);
  assert.notEqual(first.gid, second.gid);
  assert.ok(first.uid >= 100_000 && first.uid <= 100_001);
  assert.ok(second.uid >= 100_000 && second.uid <= 100_001);
  assert.throws(
    () => allocate(100_000, 100_000, "task-c"),
    error => error.code === "FIRECRACKER_IDENTITY_POOL_EXHAUSTED"
  );
  first.release();
  first.release();
  const third = allocate(100_000, 100_000, "task-c");
  assert.ok([first.uid, second.uid].includes(third.uid));
  third.release();
  second.release();
});

test("Firecracker identity allocator rejects invalid pool sizes and bases", () => {
  assert.throws(() => createFirecrackerIdentityAllocator(0), /pool size/);
  const allocate = createFirecrackerIdentityAllocator(1);
  assert.throws(() => allocate(1, 100_000, "bad"), /UID\/GID bases/);
});

test("Firecracker host preflight is disabled unless mode, assets, KVM and pinned identities are configured", async () => {
  const status = await inspectFirecrackerHost({});
  assert.equal(status.ready, false);
  assert.equal(status.code, "FIRECRACKER_NOT_ENABLED");
  assert.equal(getResearchExecutionStatus({ AVRONE_I2_EXECUTION_MODE: "firecracker" }).ready, false);
});

test("jailer arguments enforce a non-system identity and bounded cgroup/resource profile", () => {
  const args = buildJailerArgs({
    id: randomUUID(),
    firecrackerBin: "/opt/firecracker/firecracker",
    jailRootBase: "/run/avrone-fc",
    uid: 100000,
    gid: 100000,
    memoryMiB: 1536,
    memoryOverheadMiB: 512,
    pids: 128,
    vcpus: 1
  });
  assert.ok(args.includes("--new-pid-ns"));
  assert.ok(args.indexOf("--") > args.indexOf("--new-pid-ns"));
  assert.ok(args.indexOf("--api-sock") > args.indexOf("--"));
  assert.ok(args.includes("--parent-cgroup"));
  assert.ok(args.includes("avrone-i2"));
  assert.ok(args.includes("--cgroup-version"));
  assert.ok(args.includes("memory.max=2147483648"));
  assert.ok(args.includes("pids.max=128"));
  assert.ok(args.includes("cpu.max=100000 100000"));
  assert.ok(args.includes("--resource-limit"));
  assert.throws(() => buildJailerArgs({
    id: randomUUID(), firecrackerBin: "/fc", jailRootBase: "/run/fc",
    uid: 0, gid: 0, memoryMiB: 1536, pids: 128, vcpus: 1
  }), /outside the approved profile/);
});

test("Firecracker device configuration has only rootfs and vsock, with no guest network interface", () => {
  const config = buildFirecrackerConfig();
  assert.deepEqual(config.map(item => item.path), [
    "/machine-config", "/boot-source", "/drives/rootfs", "/vsock", "/actions"
  ]);
  assert.equal(config.find(item => item.path === "/vsock").body.guest_cid, 3);
  assert.equal(config.some(item => /network|tap|iface/i.test(item.path)), false);
  assert.equal(config.find(item => item.path === "/boot-source").body.boot_args.includes("ip="), false);
});

test("Firecracker executor fails closed when host preflight fails and never invokes a driver", async () => {
  let driverCalled = false;
  const executor = createFirecrackerExecutor({
    env: { AVRONE_I2_EXECUTION_MODE: "firecracker" },
    inspect: async () => ({ ready: false, code: "KVM_MISSING", reason: "KVM not available in this test host" }),
    driver: { async run() { driverCalled = true; } },
    tools: []
  });
  const status = await executor.status();
  assert.equal(status.ready, false);
  assert.equal(status.active_mode, null);
  await assert.rejects(() => executor.execute(task()), /KVM not available/);
  assert.equal(driverCalled, false);
});

test("Firecracker host retries guest vsock startup until the guest listener is ready", async t => {
  const socketPath = path.join(os.tmpdir(), "avrone-i2-vsock-retry-" + randomUUID() + ".sock");
  const server = net.createServer();
  let attempts = 0;
  server.on("connection", socket => {
    attempts += 1;
    if (attempts === 1) {
      socket.destroy();
      return;
    }
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index >= 0) {
        assert.equal(buffer.slice(0, index), "CONNECT 52");
        socket.write("OK 52\n");
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const socket = await connectFirecrackerGuestChannel({
    socketPath,
    startupTimeoutMs: 2500,
    attemptTimeoutMs: 400,
    retryDelayMs: 50
  });
  assert.ok(attempts >= 2);
  socket.destroy();
  await new Promise(resolve => server.close(resolve));
  await unlink(socketPath).catch(() => {});
});

test("Firecracker guest broker restricts search and scrape to task domains and captures page receipts", async t => {
  const called = [];
  const tools = [
    {
      name: "web.search",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      async run(args) {
        called.push(["search", args.query]);
        return {
          engine: "fixture",
          results: [
            { title: "Allowed", url: "https://example.org/allowed", snippet: "safe" },
            { title: "Subdomain", url: "https://docs.example.org/allowed", snippet: "safe" },
            { title: "Denied", url: "https://outside.test/denied", snippet: "unsafe" }
          ]
        };
      }
    },
    {
      name: "web.scrape",
      parameters: { type: "object", properties: { url: { type: "string" } } },
      async run(args, context) {
        called.push(["scrape", args.url]);
        assert.equal(context.allowHost("docs.example.org"), true);
        return {
          status: 200,
          url: args.url,
          title: "Primary source",
          text: "Directly captured page text.",
          truncated: false
        };
      }
    }
  ];
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  const hostStatus = {
    ready: true,
    microvm_executor_integrated: true,
    version: "1.14.0",
    uid, gid,
    assets: { kernel: { sha256: "a".repeat(64) }, rootfs: { sha256: "b".repeat(64) } }
  };
  let capturedBrokerPath;
  const driver = {
    async run(request, { broker, identity }) {
      const socketPath = path.join(os.tmpdir(), "avrone-i2-broker-" + randomUUID() + ".sock");
      capturedBrokerPath = socketPath;
      const stop = await broker.listen(socketPath, identity);
      try {
        const search = await socketRequest(socketPath, { op: "web.search", args: { query: "public evidence" } });
        assert.equal(search.results.length, 2);
        assert.ok(search.results.every(item => new URL(item.url).hostname.endsWith("example.org")));
        const denied = await socketRequest(socketPath, { op: "web.scrape", args: { url: "https://outside.test/nope" } });
        assert.match(denied.error, /outside this task/);
        const scraped = await socketRequest(socketPath, { op: "web.scrape", args: { url: "https://docs.example.org/source" } });
        assert.equal(scraped.status, 200);
        assert.equal(scraped.text, "Directly captured page text.");
        const unknown = await socketRequest(socketPath, { op: "host.shell", args: {} });
        assert.match(unknown.error, /not allowed/);
        return { ok: true, task_id: request.task_id };
      } finally {
        await stop();
        await unlink(socketPath).catch(() => {});
      }
    }
  };
  const executor = createFirecrackerExecutor({
    env: { AVRONE_I2_EXECUTION_MODE: "firecracker" },
    tools,
    inspect: async () => hostStatus,
    identityAllocator: (uidBase, gidBase) => ({ uid: uidBase, gid: gidBase, release() {} }),
    driver
  });
  t.after(async () => { if (capturedBrokerPath) await unlink(capturedBrokerPath).catch(() => {}); });
  const result = await executor.execute(task());
  assert.equal(result.schema, "avrone-i2.grok-dispatch-response/v1");
  assert.equal(result.task_id, task().task_id);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].url, "https://docs.example.org/source");
  assert.equal(result.results[0].content, "Directly captured page text.");
  assert.deepEqual(called, [
    ["search", "public evidence"],
    ["scrape", "https://docs.example.org/source"]
  ]);
});
test("Firecracker identity lease is released when guest startup or execution fails", async () => {
  let released = 0;
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  const executor = createFirecrackerExecutor({
    env: { AVRONE_I2_EXECUTION_MODE: "firecracker" },
    tools: [
      { name: "web.search", parameters: { type: "object", properties: {} }, run: async () => ({ results: [] }) },
      { name: "web.scrape", parameters: { type: "object", properties: {} }, run: async () => ({ error: "not used" }) }
    ],
    inspect: async () => ({ ready: true, uid, gid }),
    identityAllocator: (uidBase, gidBase) => ({
      uid: uidBase,
      gid: gidBase,
      release() { released += 1; }
    }),
    driver: {
      async run() {
        throw Object.assign(new Error("simulated guest failure"), { code: "FIRECRACKER_GUEST_FAILED" });
      }
    }
  });

  await assert.rejects(() => executor.execute(task()), /simulated guest failure/);
  assert.equal(released, 1);
});
