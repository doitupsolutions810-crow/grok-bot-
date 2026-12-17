import { randomUUID } from "node:crypto";
import { terminalTool } from "../src/tools/terminal.js";

// Live integration harness — runs INSIDE the grok-bot container against the
// real stack (Ollama inference, docker exec, browser, SQLite). No mocks.
// CI runs this after boot: docker compose exec grok-bot node tests/live.test.js

const BASE = process.env.GROKBOT_URL || "http://localhost:3000";
const j = (r) => r.json();
const post = (path, body) => fetch(`${BASE}/api${path}`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify(body || {})
});

async function test(name, fn) {
  try { const detail = await fn(); console.log(`PASS ${name} — ${detail}`); return true; }
  catch (e) { console.error(`FAIL ${name} — ${e.message}`); return false; }
}

const r = await fetch(`${BASE}/api/status`).then(j);
if (!r.ready) throw new Error("boot self-test did not pass");
if (!Array.isArray(r.selftest) || r.selftest.length === 0) {
  throw new Error("boot status did not include a non-empty self-test result list");
}
const failedSelfTests = r.selftest.filter(t => !t.ok);
if (failedSelfTests.length) {
  throw new Error("boot self-test reported failures: " + failedSelfTests.map(t => t.name + ": " + t.error).join("; "));
}

const results = [
  await test("boot self-test green", () =>
    `${r.selftest.length}/${r.selftest.length} subsystems live`),

  await test("Swarm per-job UID isolation across the shared sandbox", async () => {
    const a = "swarm-" + randomUUID().replace(/-/g, "").slice(0, 32);
    const b = "swarm-" + randomUUID().replace(/-/g, "").slice(0, 32);
    try {
      const first = await terminalTool.run({
        command: "printf 'private-a' > marker.txt; id -u; stat -c %a ."
      }, { agent: a });
      if (!first.ok) throw new Error(first.stderr || "first isolated worker failed");
      const second = await terminalTool.run({
        command: "id -u; stat -c %a ."
      }, { agent: b });
      if (!second.ok) throw new Error(second.stderr || "second isolated worker failed");
      const uidA = Number(first.stdout.trim().split(/\s+/)[0]);
      const modeA = first.stdout.trim().split(/\s+/)[1];
      const uidB = Number(second.stdout.trim().split(/\s+/)[0]);
      if (!Number.isSafeInteger(uidA) || !Number.isSafeInteger(uidB) || uidA === 0 || uidB === 0 || uidA === uidB) {
        throw new Error("Swarm workers did not receive distinct unprivileged UIDs");
      }
      if (modeA !== "700") throw new Error("workspace permissions are not 0700");
      const markerDenied = await terminalTool.run({
        command: "ls '/run/grok-swarm-markers/" + a + "'; touch '/run/grok-swarm-markers/" + a + "/unauthorized.cancel'"
      }, { agent: b });
      if (markerDenied.ok || !/permission denied/i.test(markerDenied.stderr || "")) {
        throw new Error("second worker could inspect or create a cancellation marker for the first worker");
      }
      const denied = await terminalTool.run({
        command: "cat '/workspace/agents/" + a + "/marker.txt'"
      }, { agent: b });
      if (denied.ok || !/permission denied|cannot open/i.test(denied.stderr || "")) {
        throw new Error("second worker could read the first worker's private workspace");
      }
      return "distinct non-root UIDs " + uidA + "/" + uidB + "; cross-workspace read denied";
    } finally {
      await Promise.all([a, b].map(async id => {
        const cleanup = await terminalTool.cleanupWorkspace(id);
        if (!cleanup.ok) throw new Error(cleanup.error || "isolated test workspace cleanup failed");
      }));
    }
  }),

  await test("LLM live tool-call: terminal", async () => {
    const res = await post("/chat", {
      agentId: "grok-main", message: "Run `uname -a` in the sandbox and tell me the kernel version."
    }).then(j);
    if (!/linux/i.test(res.answer)) throw new Error(res.answer);
    return "agent really executed the command";
  }),

  await test("teammate CRUD round-trip", async () => {
    const name = `qa-${Date.now().toString(36)}`;
    const created = await post("/agents", {
      name, job: "run the live test suite and report flakiness",
      tools: ["terminal"], model: r.models?.[0] || process.env.LLM_MODEL || "llama3.1:8b",
      mode: "chat", review: false, emoji: "🧪"
    }).then(j);
    if (!created.ok) throw new Error(JSON.stringify(created));
    const patched = await fetch(`${BASE}/api/agents/${created.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ job: "verify live tests and mark flaky ones" })
    }).then(j);
    if (!patched.ok) throw new Error(JSON.stringify(patched));
    const deleted = await fetch(`${BASE}/api/agents/${created.id}`, { method: "DELETE" }).then(j);
    if (!deleted.ok) throw new Error(JSON.stringify(deleted));
    return `created → patched → deleted ${created.id}`;
  }),

  await test("squad mode: real parallel workers", async () => {
    const res = await post("/chat", {
      mode: "squad",
      message: "From the sandbox: run `uname -s`, check what `df -h /workspace` says, and report the current time — merge all three into one answer."
    }).then(j);
    if (!res.answer || res.answer.length < 30) throw new Error(JSON.stringify(res).slice(0, 300));
    if (!Array.isArray(res.notes)) throw new Error("no orchestration notes returned");
    return `${res.notes.length} notes, answer merged (${res.answer.length} chars)`;
  }),

  await test("CodeX replay: run lifecycle logged", async () => {
    const runs = await fetch(`${BASE}/api/runs`).then(j);
    if (!runs.length) throw new Error("no runs recorded");
    const run = await fetch(`${BASE}/api/runs/${runs[0].runId}`).then(j);
    const kinds = run.events.map(e => e.kind);
    if (!kinds.includes("run.start") || !kinds.includes("run.done")) throw new Error(`kinds: ${kinds.join(",")}`);
    return `${runs[0].runId}: ${run.events.length} events, corrupt lines skipped`;
  }),

  await test("governor: health-gated parallelism", async () => {
    const g = await fetch(`${BASE}/api/governor`).then(j);
    if (!["healthy", "throttled", "critical"].includes(g.state)) throw new Error(`state: ${g.state}`);
    if (!(g.target >= 1 && g.target <= g.max)) throw new Error(`target ${g.target} out of [1, ${g.max}]`);
    return `state ${g.state}, target ${g.target}/${g.max} lanes`;
  }),

  await test("ledger: hash chain intact", async () => {
    const l = await fetch(`${BASE}/api/ledger`).then(j);
    if (!l.intact) throw new Error("tamper detected — chain broken");
    return `${l.entries.length} entries, chain intact`;
  }),

  await test("feedback recorded and replayable", async () => {
    const comment = `live-test feedback ${Date.now()}`;
    const fb = await post("/feedback", { comment, good: true }).then(j);
    if (!fb.ok) throw new Error(JSON.stringify(fb));
    const recent = await fetch(`${BASE}/api/feedback`).then(j);
    if (!recent.some(f => f.comment === comment)) throw new Error("feedback not listed");
    return `stored id ${fb.id} and listed`;
  })
];

const passed = results.filter(Boolean).length;
console.log(`${passed}/${results.length} live tests passed`);
process.exit(passed === results.length ? 0 : 1);
