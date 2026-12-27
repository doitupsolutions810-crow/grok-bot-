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

  await test("LLM live tool-call: terminal", async () => {
    const res = await post("/chat", {
      agentId: "grok-main",
      message: "You must use the terminal tool exactly once. Call it with command `uname -s`; do not answer from prior knowledge. After the tool returns, state the operating-system name."
    }).then(j);
    if (!/linux/i.test(res.answer || "")) throw new Error(JSON.stringify(res).slice(0, 600));
    const traces = await fetch(`${BASE}/api/traces?limit=100`).then(j);
    const executed = traces.find(item => item.tool === "terminal" && String(item.args).includes("uname -s"));
    if (!executed || Number(executed.ok) !== 1) throw new Error("terminal tool execution was not recorded as successful");
    return "agent invoked terminal; trace ledger confirms successful sandbox execution";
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
    // Squad runs can legitimately exceed fetch's default 300 s response-header
    // timeout. The streaming route sends headers immediately and reports notes
    // while the real workers execute.
    const response = await post("/chat/stream", {
      mode: "squad",
      message: "From the sandbox: run `uname -s`, check what `df -h /workspace` says, and report the current time — merge all three into one answer."
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const raw = await response.text();
    const events = raw.split(/\r?\n/)
      .filter(line => line.startsWith("data: "))
      .map(line => line.slice(6))
      .filter(data => data !== "[DONE]")
      .map(data => JSON.parse(data));
    const answer = events.map(event => event.delta || "").join("");
    const notes = events.map(event => event.note).filter(Boolean);
    if (answer.startsWith("orchestration failed:")) throw new Error(answer);
    if (answer.length < 30) throw new Error(`short or empty streamed answer: ${raw.slice(0, 300)}`);
    if (!notes.some(note => note.startsWith("Workers done:"))) throw new Error("stream ended without a worker-completion note");
    return `${notes.length} notes, answer merged (${answer.length} chars)`;
  }),

  await test("CodeX replay: completed run lifecycle logged", async () => {
    const runs = await fetch(`${BASE}/api/runs`).then(j);
    if (!runs.length) throw new Error("no runs recorded");
    const completed = runs.find(item => item.done);
    if (!completed) throw new Error("no completed run recorded");
    const run = await fetch(`${BASE}/api/runs/${completed.runId}`).then(j);
    const kinds = run.events.map(e => e.kind);
    if (!kinds.includes("run.start") || !kinds.includes("run.done")) throw new Error(`kinds: ${kinds.join(",")}`);
    return `${completed.runId}: ${run.events.length} events, full lifecycle`;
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
    if (!fb.ok || !Number.isInteger(fb.id) || fb.id <= 0) throw new Error(JSON.stringify(fb));
    const recent = await fetch(`${BASE}/api/feedback`).then(j);
    if (!recent.some(f => f.id === fb.id && f.comment === comment)) throw new Error("feedback id/comment not replayable");
    return `stored id ${fb.id} and listed`;
  })
];

const passed = results.filter(Boolean).length;
console.log(`${passed}/${results.length} live tests passed`);
process.exit(passed === results.length ? 0 : 1);
