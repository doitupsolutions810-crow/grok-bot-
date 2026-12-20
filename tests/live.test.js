// Live integration harness — runs INSIDE the grok-bot container against the
// real stack (Ollama inference, docker exec, browser, SQLite). No mocks.
// CI runs this after boot: docker compose exec grok-bot node tests/live.test.js

const BASE = process.env.GROKBOT_URL || "http://localhost:3000";
// every /api call carries the control-API token (CI sets API_TOKEN)
{
  const raw = globalThis.fetch;
  globalThis.fetch = (url, o = {}) => raw(url, process.env.API_TOKEN && String(url).includes("/api/")
    ? { ...o, headers: { ...(o.headers || {}), authorization: `Bearer ${process.env.API_TOKEN}` } } : o);
}
const j = (r) => r.json();
// POST over node:http with no client timeout. Global fetch (undici) gives up after 300 s
// without response headers, and a CPU-only squad run takes longer than that: live run
// 45775974761 failed "squad mode" with a bare "fetch failed" at exactly five minutes.
import http from "node:http";
const post = (path, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body || {});
  const req = http.request(`${BASE}/api${path}`, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...(process.env.API_TOKEN ? { authorization: `Bearer ${process.env.API_TOKEN}` } : {}) } }, res => {
    let buf = ""; res.setEncoding("utf8");
    res.on("data", c => { buf += c; });
    res.on("end", () => resolve({ status: res.statusCode, ok: res.statusCode < 400, json: async () => JSON.parse(buf), text: async () => buf }));
  });
  req.setTimeout(0);
  req.on("error", reject);
  req.end(data);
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
    // Proof is the terminal's own output in the Lattice, not the model's wording: in run
    // 45777756622 the agent really ran uname (its answer quoted kernel 7.0.0-1014-aws) yet
    // never said "Linux", and the old answer-regex failed it.
    const since = ((await fetch(`${BASE}/api/lattice/events?limit=1`).then(j)).events || []).at(-1)?.id || 0;
    const ask = () => post("/chat", {
      agentId: "grok-main", message: "Run `uname -a` in the sandbox with the terminal tool and tell me the kernel version."
    }).then(j);
    // a busy CPU runner can time the 3B model out once (run 50491350824): that is a clear error, not a missing answer; retry once
    let res = await ask();
    if (!res.answer && /timed out/i.test(res.error || "")) res = await ask();
    if (typeof res.answer !== "string") throw new Error(`chat returned no answer: ${res.error || JSON.stringify(res).slice(0, 200)}`);
    const results = (await fetch(`${BASE}/api/lattice/events?agent=grok-main&kind=tool_result&since=${since}&limit=200`).then(j)).events || [];
    const ran = results.find(e => /^terminal: /.test(e.text) && /linux/i.test(e.text));
    if (!ran) throw new Error(`no terminal output from uname: ${res.answer}`);
    const kernel = (ran.text.match(/\b\d+\.\d+\.\d+[-\w.]*/) || [""])[0];
    if (kernel && !res.answer.includes(kernel.split("-")[0])) throw new Error(`ran uname (kernel ${kernel}) but the answer does not report it: ${res.answer}`);
    return `agent really executed uname${kernel ? ` (kernel ${kernel})` : ""}`;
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
    const instr = await fetch(`${BASE}/api/agents/${created.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instructions: "Always end with the word VERIFIED." })
    }).then(j);
    if (!instr.ok) throw new Error(JSON.stringify(instr));
    const got = await fetch(`${BASE}/api/agents/${created.id}`).then(j);
    if (!/VERIFIED/.test(got.effectivePrompt || "")) throw new Error("custom instructions missing from effective prompt");
    const deleted = await fetch(`${BASE}/api/agents/${created.id}`, { method: "DELETE" }).then(j);
    if (!deleted.ok) throw new Error(JSON.stringify(deleted));
    return `created → patched → deleted ${created.id}`;
  }),

  await test("named custom agents on the live stack: any script, no overwrites, instructions reach a real run", async () => {
    const stamp = Date.now().toString(36);
    const name = `Агент ${stamp}`;
    const created = await post("/agents", { name, instructions: "Reply in one short sentence. Start your reply with the word OWL." }).then(j);
    if (!created.ok || !/^agent-/.test(created.id || "")) throw new Error(`mixed-script name refused or not given an agent- hash id: ${JSON.stringify(created)}`);
    const clash = await post("/bots", { name, instructions: "overwrite attempt" }).then(j);
    if (!clash.error) throw new Error(`POST /bots overwrote ${created.id}: ${JSON.stringify(clash)}`);
    const got = await fetch(`${BASE}/api/agents/${created.id}`).then(j);
    if (!/Start your reply with the word OWL/.test(got.effectivePrompt || "")) throw new Error("instructions lost after the /bots clash");
    let res = await post("/chat", { agentId: name, message: "Say hello to the team." }).then(j);
    // a busy CPU runner can time the 3B model out once; the error must be the clear timeout one, then retry
    // the 3B model also sometimes returns an empty answer on a loaded runner: retry timeouts and empties up to twice
    for (let i = 0; i < 2 && (!res.answer || !String(res.answer).trim()) && (!res.error || /timed out/i.test(res.error)); i++) res = await post("/chat", { agentId: name, message: "Say hello to the team in one sentence." }).then(j);
    if (!res.answer) throw new Error(`no answer from ${name}: ${JSON.stringify(res).slice(0, 300)}`);
    await fetch(`${BASE}/api/agents/${created.id}`, { method: "DELETE" });
    return `${created.id} answered by name (${/^\W*owl\b/i.test(res.answer) ? "followed" : "did not follow"} its instruction): ${res.answer.slice(0, 80)}`;
  }),

  await test("many named custom agents on the live stack: create 50, look up, chat by name, delete all", async () => {
    const stamp = Date.now().toString(36), ids = [];
    const names = ["Агент", "調査係", "Scout", "وكيل", "Éclair"];
    try {
      for (let i = 0; i < 50; i += 10) {
        const batch = await Promise.all(Array.from({ length: 10 }, (_, k) => post("/agents", { name: `${names[(i + k) % 5]} ${stamp} ${i + k}`, instructions: `You are helper ${i + k}. Keep replies to one sentence.` }).then(j)));
        for (const c of batch) { if (!c.ok) throw new Error(`create failed: ${JSON.stringify(c)}`); ids.push(c.id); }
      }
      if (new Set(ids).size !== 50) throw new Error("duplicate ids among 50 parallel creates");
      const t0 = Date.now();
      const list = await fetch(`${BASE}/api/agents`).then(j);
      const listMs = Date.now() - t0;
      const have = new Set((list.bots || []).map(b => b.id));
      const missing = ids.filter(id => !have.has(id));
      if (missing.length) throw new Error(`${missing.length} agents missing from the roster`);
      if (listMs > 3000) throw new Error(`list took ${listMs}ms with 50 agents`);
      // chat with two by name; a slow or empty model answer is not a failure of this test
      let answered = 0;
      for (const k of [3, 41]) {
        const res = await post("/chat", { agentId: `${names[k % 5]} ${stamp} ${k}`, message: "Say hi in one word." }).then(j).catch(() => ({}));
        if (res.answer) answered++;
        else if (res.error && !/timed out/i.test(res.error)) throw new Error(`chat by name failed: ${JSON.stringify(res).slice(0, 200)}`);
      }
      return `50 agents created in parallel, listed in ${listMs}ms, ${answered}/2 chats answered by name`;
    } finally {
      await Promise.all(ids.map(id => fetch(`${BASE}/api/agents/${id}`, { method: "DELETE" }).catch(() => {})));
      const left = await fetch(`${BASE}/api/agents`).then(j).catch(() => ({ bots: [] }));
      if ((left.bots || []).some(b => ids.includes(b.id))) throw new Error("some of the 50 agents were not deleted");
    }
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
    // The newest run can still be in flight (an earlier test may have given up on it), so
    // look for a finished run among the recent ones instead of assuming runs[0] is done.
    const runs = await fetch(`${BASE}/api/runs`).then(j);
    if (!runs.length) throw new Error("no runs recorded");
    let seen = [];
    for (const r0 of runs.slice(0, 10)) {
      const run = await fetch(`${BASE}/api/runs/${r0.runId}`).then(j);
      const kinds = run.events.map(e => e.kind);
      seen.push(`${r0.runId}: ${[...new Set(kinds)].join(",")}`);
      if (kinds.includes("run.start") && kinds.includes("run.done")) return `${r0.runId}: ${run.events.length} events, full lifecycle`;
    }
    throw new Error(`no finished run; ${seen.join(" | ").slice(0, 400)}`);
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
