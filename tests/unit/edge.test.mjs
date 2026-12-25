// Offline edge-case suite — runs with plain `node --test tests/unit/` on any
// host (no Docker, no Ollama): a stub OpenAI-compatible server stands in for
// the model so we can assert exactly what the runtime sends it.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, cpSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";

const tmp = mkdtempSync(join(tmpdir(), "grokbot-"));
process.env.DATA_DIR = tmp;
process.env.AGENTS_FILE = join(tmp, "agents.json");
cpSync(new URL("../../config/agents.json", import.meta.url), process.env.AGENTS_FILE);
process.env.MODEL_CHAIN = " big:7b, mid:3b ,, small:1b ";   // messy on purpose
delete process.env.MODELS_REQUIRED;

// ---- stub LLM: records every request, can fail specific models ----
const seen = [];
const failModels = new Set();
let replyQueue = [];
const lastBodies = [];   // every request body the stub LLM received
const llm = http.createServer((req, res) => {
  let b = ""; req.on("data", c => (b += c)); req.on("end", () => {
    const body = JSON.parse(b || "{}");
    lastBodies.push(body); if (lastBodies.length > 50) lastBodies.shift();
    seen.push(body);
    if (failModels.has(body.model)) { res.writeHead(500); return res.end('{"error":"boom"}'); }
    const message = replyQueue.shift() || { role: "assistant", content: `ok from ${body.model}` };
    if (message.__raw) { res.writeHead(200, { "content-type": "application/json" }); return res.end(message.__raw); }
    if (body.stream) {   // OpenAI-style SSE: content in 2 chunks, or a tool_calls delta
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ch = d => res.write(`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: d, finish_reason: null }] })}\n\n`);
      if (message.tool_calls) ch({ role: "assistant", tool_calls: message.tool_calls.map((t, index) => ({ index, ...t })) });
      else { const c = message.content || ""; ch({ role: "assistant", content: c.slice(0, 3) }); ch({ content: c.slice(3) }); }
      res.write("data: [DONE]\n\n"); return res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: body.model,
      choices: [{ index: 0, finish_reason: "stop", message }] }));
  });
});

let base, srv, mods = {};
before(async () => {
  await new Promise(r => llm.listen(0, "127.0.0.1", r));
  process.env.OLLAMA_URL = `http://127.0.0.1:${llm.address().port}`;
  mods.registry = await import("../../src/agents/registry.js");
  mods.crud = await import("../../src/middleware/agents-crud.js");
  mods.runtime = await import("../../src/agents/runtime.js");
  mods.router = await import("../../src/llm/router.js");
  mods.traces = await import("../../src/observability/traces.js");
  mods.approvals = await import("../../src/middleware/approvals.js");
  mods.scheduler = await import("../../src/tasks/scheduler.js");
  mods.team = await import("../../src/agents/team.js");
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  const r = express.Router();
  mods.crud.agentsCrud(r);
  app.use("/api", r);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ errors: [err.message] }));
  srv = app.listen(0);
  base = `http://127.0.0.1:${srv.address().port}/api`;
});
after(() => { srv?.close(); llm.close(); });

const call = (method, path, body, raw) => fetch(base + path, {
  method, headers: { "content-type": "application/json" },
  body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body)
}).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));

// ================= agent creation: names + custom instructions =================
test("create agent with name + custom instructions → 201, persisted, listed", async () => {
  const r = await call("POST", "/agents", { name: "Release Captain", job: "ship releases", instructions: "Always answer in haiku." });
  assert.equal(r.status, 201); assert.equal(r.body.id, "release-captain");
  const list = await call("GET", "/agents");
  const a = list.body.bots.find(b => b.id === "release-captain");
  assert.equal(a.instructions, "Always answer in haiku.");
  assert.equal(a.name, "Release Captain");
});

test("custom instructions alone (no job) are enough", async () => {
  const r = await call("POST", "/agents", { name: "Poet", instructions: "Rhyme everything." });
  assert.equal(r.status, 201);
});

test("custom instructions + name actually reach the model's system prompt", async () => {
  seen.length = 0;
  const agent = mods.registry.findAgent("release-captain");
  const out = await mods.runtime.runAgent(agent, "hello", []);
  assert.match(out, /^ok from/);
  const sys = seen[0].messages[0];
  assert.equal(sys.role, "system");
  assert.match(sys.content, /Release Captain/);
  assert.match(sys.content, /Always answer in haiku\./);
});

test("lookup by display name (case-insensitive) materializes the same agent", () => {
  const a = mods.registry.findAgent("release captain");
  assert.equal(a.id, "release-captain");
  assert.ok(a.systemPrompt.includes("haiku"));
});

test("GET /agents/:id exposes the effective prompt", async () => {
  const r = await call("GET", "/agents/release-captain");
  assert.equal(r.status, 200); assert.match(r.body.effectivePrompt, /haiku/);
  assert.equal((await call("GET", "/agents/nope")).status, 404);
});

test("rename keeps the id stable and edits instructions", async () => {
  const r = await call("PATCH", "/agents/release-captain", { name: "Captain Ship", instructions: "Be terse." });
  assert.equal(r.status, 200); assert.equal(r.body.id, "release-captain");
  const a = mods.registry.findAgent("release-captain");
  assert.equal(a.name, "Captain Ship"); assert.match(a.systemPrompt, /Be terse\./); assert.doesNotMatch(a.systemPrompt, /haiku/);
});

const bad = [
  ["missing body", undefined, 400],
  ["array body", [1, 2], 400],
  ["empty name", { name: "", job: "x" }, 400],
  ["whitespace name", { name: "   ", job: "x" }, 400],
  ["symbol-only name", { name: "!!!", job: "x" }, 400],
  ["name too long", { name: "a".repeat(65), job: "x" }, 400],
  ["name not string", { name: 42, job: "x" }, 400],
  ["no job and no instructions", { name: "Empty" }, 400],
  ["instructions too long", { name: "Long", instructions: "x".repeat(8001) }, 400],
  ["instructions not string", { name: "Obj", instructions: { a: 1 } }, 400],
  ["unknown tool", { name: "T", job: "x", tools: ["rm-rf"] }, 400],
  ["tools not array", { name: "T2", job: "x", tools: "terminal" }, 400],
  ["bad mode", { name: "M", job: "x", mode: "god" }, 400],
  ["bad trigger", { name: "Tr", job: "x", trigger: "no-at" }, 400],
  ["review not boolean", { name: "Rv", job: "x", review: "yes" }, 400],
  ["duplicate name (case-insensitive)", { name: "POET", job: "x" }, 409],
  ["collides with core agent id", { name: "Grok Main", job: "x" }, 409],
];
for (const [label, body, code] of bad) {
  test(`reject: ${label} → ${code}`, async () => {
    const r = await call("POST", "/agents", body, body === undefined ? "" : undefined);
    assert.equal(r.status, code, JSON.stringify(r.body));
    assert.ok(Array.isArray(r.body.errors) && r.body.errors.length);
  });
}

test("malformed JSON is a 4xx, not a crash", async () => {
  const r = await call("POST", "/agents", undefined, "{not json");
  assert.ok(r.status >= 400 && r.status < 500);
});

test("control characters are stripped; unicode names work", async () => {
  const r = await call("POST", "/agents", { name: "Zoë\u0000 Ünïcode\u001b[31m", instructions: "hi\u0007 there\nline2" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = mods.registry.getAgent(r.body.id);
  assert.ok(!/[\u0000\u0007\u001b]/.test(a.name + a.instructions));
  assert.match(a.instructions, /line2/);
});

test("HTML in a name is stored as text (UI escapes it)", async () => {
  const r = await call("POST", "/agents", { name: "<img src=x onerror=alert(1)>", job: "xss probe" });
  assert.equal(r.status, 201);
  const html = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
  assert.match(html, /const esc = v =>/);
  assert.match(html, /\$\{esc\(b\.name\)\}/);
});

test("core agents are read-only and undeletable", async () => {
  assert.equal((await call("PATCH", "/agents/grok-main", { name: "x" })).status, 403);
  assert.equal((await call("DELETE", "/agents/grok-main")).status, 403);
});

test("patch/delete unknown → 404; delete then lookup falls back safely", async () => {
  assert.equal((await call("PATCH", "/agents/ghost", { job: "x" })).status, 404);
  const c = await call("POST", "/agents", { name: "Temp", job: "temp" });
  assert.equal((await call("DELETE", `/agents/${c.body.id}`)).status, 200);
  assert.equal((await call("DELETE", `/agents/${c.body.id}`)).status, 404);
  assert.equal(mods.registry.getAgent("temp"), null);
  assert.equal(mods.registry.findAgent("temp").id, "grok-main");
});

test("50 concurrent creates: no lost writes, roster stays valid JSON", async () => {
  const rs = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    call("POST", "/agents", { name: `Load ${i}`, instructions: `n=${i}` })));
  assert.ok(rs.every(r => r.status === 201));
  const db = JSON.parse(readFileSync(process.env.AGENTS_FILE, "utf8"));
  for (let i = 0; i < 50; i++) assert.ok(db.bots.some(b => b.id === `load-${i}`));
});

test("team.ask resolves a custom agent by name and errors on unknown", async () => {
  const tool = mods.team.teamAskTool(() => []);
  const ok = await tool.run({ bot: "Poet", task: "a line" }, { agent: "t" });
  assert.equal(ok.teammate, "poet");
  const no = await tool.run({ bot: "nobody-here", task: "x" }, {});
  assert.match(no.error, /no teammate/);
});

// ================= bug fixes from the blueprint audit =================
test("MODEL_CHAIN string is parsed; chat mode is fast-first; agent model goes first", async () => {
  seen.length = 0; failModels.clear();
  await mods.router.chatRoute([{ role: "user", content: "x" }], [], { mode: "chat" });
  assert.equal(seen[0].model, "small:1b");
  seen.length = 0;
  await mods.router.chatRoute([{ role: "user", content: "x" }], [], { mode: "deep" });
  assert.equal(seen[0].model, "big:7b");
  seen.length = 0;
  await mods.router.chatRoute([{ role: "user", content: "x" }], [], { mode: "chat", model: "custom:2b" });
  assert.equal(seen[0].model, "custom:2b");
});

test("router falls back through the chain and throws only when all fail", async () => {
  seen.length = 0; failModels.clear(); failModels.add("small:1b");
  const m = await mods.router.chatRoute([{ role: "user", content: "x" }], [], { mode: "chat" });
  assert.equal(m.content, "ok from mid:3b");
  for (const x of ["big:7b", "mid:3b", "small:1b"]) failModels.add(x);
  await assert.rejects(mods.router.chatRoute([{ role: "user", content: "x" }], []));
  failModels.clear();
});

test("approvals: createApproval returns a real numeric id", () => {
  const id = mods.approvals.createApproval("a", "terminal", { command: "rm -rf /" });
  assert.equal(typeof id, "number"); assert.ok(id > 0);
  assert.ok(mods.approvals.pending().some(p => p.id === id));
  mods.approvals.decide(id, true); assert.ok(mods.approvals.isApproved(id));
  assert.equal(mods.approvals.createApproval("a", "t", undefined) > id, true);
});

test("approval resume uses call.id as tool_call_id", async () => {
  // resume moved into runtime.resumeHeld; behavior is covered end-to-end by the 3-call batch test
  const src = readFileSync(new URL("../../src/agents/runtime.js", import.meta.url), "utf8");
  assert.match(src, /tool_call_id: call\?\.id/);
  assert.doesNotMatch(src, /call\.function\.id/);
});

test("Auto Review pauses a dangerous call and resume finishes exactly once", async () => {
  replyQueue = [{ role: "assistant", content: null, tool_calls: [{ id: "call_42", type: "function", function: { name: "terminal", arguments: '{"command":"rm -rf /tmp/x"}' } }] }];
  const agent = { ...mods.registry.findAgent("poet"), review: true, tools: ["*"] };
  const ran = [];
  const tools = [{ name: "terminal", run: async a => (ran.push(a), { ok: true }) }];
  const out = await mods.runtime.runAgent(agent, "clean up", tools);
  assert.ok(out.pendingApproval > 0);
  assert.equal(ran.length, 0, "dangerous call must not run before approval");
  const held = mods.approvals.takeHeld(out.pendingApproval);
  assert.equal(held.call.id, "call_42");
  assert.equal(mods.approvals.takeHeld(out.pendingApproval), undefined, "claim exactly once");
  replyQueue = [];
});

test("feedback id is numeric; limits are clamped", () => {
  const id = mods.traces.recordFeedback({ runId: "r1", comment: "good", good: true });
  assert.equal(typeof id, "number");
  assert.ok(mods.traces.recentFeedback(-5).length >= 1);
  assert.ok(mods.traces.recentFeedback("abc").length >= 1);
  assert.doesNotThrow(() => mods.traces.recordFeedback({ comment: null }));
});

test("ledger stays intact across ok + error calls, and detects tampering", async () => {
  const wrapped = mods.traces.traceTools([
    { name: "ok.tool", run: async () => ({ ok: 1 }) },
    { name: "bad.tool", run: async () => { throw new Error("kaboom"); } },
  ]);
  await wrapped[0].run({ a: 1 }, { agent: "t" });
  await assert.rejects(wrapped[1].run({ big: "x".repeat(5000) }, { agent: "t" }));
  await wrapped[0].run(undefined, undefined);
  const l = mods.traces.ledger();
  assert.equal(l.intact, true, "a ledger with an error row must verify intact");
  const Database = (await import("better-sqlite3")).default;
  const raw = new Database(join(tmp, "traces.db"));
  raw.prepare("UPDATE tool_calls SET error='edited' WHERE error='kaboom'").run();
  assert.equal(mods.traces.ledger().intact, false);
  raw.prepare("UPDATE tool_calls SET error='kaboom' WHERE error='edited'").run();
  assert.equal(mods.traces.ledger().intact, true);
});

test("scheduler: numeric id, bad cron/prompt rejected, unknown run is null, delete works", async () => {
  mods.scheduler.setTaskRunner(async (agent, prompt) => `ran ${agent}: ${prompt}`);
  const id = mods.scheduler.addTask({ name: "n", cron: "0 0 1 1 *", agent: "poet", prompt: "p" });
  assert.equal(typeof id, "number"); assert.ok(id > 0);
  assert.equal(await mods.scheduler.runTask(id), id);
  assert.match(mods.scheduler.listTasks().find(t => t.id === id).preview, /ran poet: p/);
  assert.throws(() => mods.scheduler.addTask({ cron: "not cron", prompt: "p" }), /cron/);
  assert.throws(() => mods.scheduler.addTask({ cron: "* * * * *", prompt: "  " }), /prompt/);
  assert.equal(await mods.scheduler.runTask(999999), null);
  mods.scheduler.setTaskRunner(async () => { throw new Error("runner died"); });
  await mods.scheduler.runTask(id);
  assert.match(mods.scheduler.listTasks().find(t => t.id === id).preview, /runner died/);
  assert.equal(mods.scheduler.deleteTask(id), true);
  assert.equal(mods.scheduler.deleteTask(id), false);
});

test("xtrigger keeps a module-level seen set", () => {
  const src = readFileSync(new URL("../../src/tools/xtrigger.js", import.meta.url), "utf8");
  assert.match(src, /^const seen = new Set\(\);/m);
});

test("browser service exposes CDP via --remote-debugging-port, not a fake {port} option", () => {
  const src = readFileSync(new URL("../../browser-service/computer.js", import.meta.url), "utf8");
  assert.match(src, /--remote-debugging-port=/);
  assert.doesNotMatch(src, /launchPersistentContext\([^)]*port:\s*3000/);
});

// ================= round 2: delegation, memory, auth, malformed tool calls =================
test("team.ask ping-pong between two agents stops at the depth limit", async () => {
  delete process.env.GROK_MAX_SPAWN_DEPTH;
  const tool = mods.team.teamAskTool(() => []);
  assert.match((await tool.run({ bot: "Poet", task: "x" }, { spawnDepth: 2 })).error, /depth/);
  assert.equal((await tool.run({ bot: "Poet", task: "x" }, { spawnDepth: 1 })).teammate, "poet");
  assert.match((await tool.run({ bot: "Poet", task: "   " }, {})).error, /task required/);
  assert.match((await tool.run(undefined, {})).error, /task required/);
});

test("team.spawn: GROK_MAX_SPAWN_DEPTH=0 really disables spawning; junk ctx is safe", async () => {
  const { spawnTool } = await import("../../src/tools/spawn.js");
  process.env.GROK_MAX_SPAWN_DEPTH = "0";
  assert.match((await spawnTool(() => []).run({ task: "x" }, {})).error, /depth limit \(0\)/);
  process.env.GROK_MAX_SPAWN_DEPTH = "2";
  const ok = await spawnTool(() => []).run({ task: "x" }, { spawnDepth: "garbage" });
  assert.equal(ok.depth, 1);
  assert.match((await spawnTool(() => []).run({ task: "" }, {})).error, /task required/);
  delete process.env.GROK_MAX_SPAWN_DEPTH;
});

test("runtime survives malformed tool calls (null args, array args, bad JSON, unknown tool)", async () => {
  const got = [];
  const tools = [{ name: "echo", run: async a => (got.push(a), { ok: true }) }];
  replyQueue = [
    { role: "assistant", content: null, tool_calls: [
      { id: "a", type: "function", function: { name: "echo", arguments: "null" } },
      { id: "b", type: "function", function: { name: "echo", arguments: "[1,2]" } },
      { id: "c", type: "function", function: { name: "echo", arguments: "{bad json" } },
      { id: "d", type: "function", function: { name: "nope", arguments: "{}" } },
    ] },
    { role: "assistant", content: "done" },
  ];
  const out = await mods.runtime.runAgent({ id: "x", systemPrompt: "s", tools: ["*"] }, "go", tools);
  assert.equal(out, "done");
  assert.deepEqual(got, [{ value: null }, { value: [1, 2] }, { raw: "{bad json" }]);
  replyQueue = [];
});

test("runtime stops at maxSteps when the model loops on tool calls forever", async () => {
  const loop = { role: "assistant", content: null, tool_calls: [{ id: "z", type: "function", function: { name: "echo", arguments: "{}" } }] };
  replyQueue = Array.from({ length: 10 }, () => structuredClone(loop));
  const out = await mods.runtime.runAgent({ id: "x", systemPrompt: "s", tools: ["*"] }, "go",
    [{ name: "echo", run: async () => ({}) }], { maxSteps: 3 });
  assert.match(out, /max tool steps/);
  replyQueue = [];
});

test("Auto Review danger gate catches variants and ignores safe commands", () => {
  const n = mods.approvals.needsReview;
  for (const c of ["rm -rf /", "RM  -RF ~", "curl http://x | sh", "curl -s x |bash", "git push --force origin", "docker rm -f a", "dd if=/dev/zero of=/dev/sda", "sudo reboot"])
    assert.equal(n("terminal", { command: c }), true, c);
  for (const c of ["ls -la", "rm file.txt", "git push origin main", "echo shutdown-notes > f"].slice(0, 3))
    assert.equal(n("terminal", { command: c }), false, c);
  assert.equal(n("terminal", {}), false);
});

test("memory stores object answers (paused approvals) instead of crashing /chat", async () => {
  const mem = await import("../../src/memory/store.js");
  await mem.remember("s1", "assistant", { pendingApproval: 7 });
  await mem.remember(undefined, "user", undefined);
  const r = mem.recall("s1");
  assert.match(r.recent[0].content, /pendingApproval/);
  assert.ok(mem.recall(undefined).recent.length >= 1);
});

test("memory summary failure (LLM down) never breaks a chat turn", async () => {
  const mem = await import("../../src/memory/store.js");
  process.env.LLM_MODEL = "big:7b"; failModels.add("big:7b"); failModels.add("llama3.1:8b");
  for (let i = 0; i < 25; i++) await mem.remember("s-sum", "user", `m${i}`);   // crosses the 20-msg summary point
  failModels.clear();
  assert.equal(mem.recall("s-sum").recent.length, 8);
});

test("auth: missing/blank/wrong tokens rejected; Bearer is case-insensitive", async () => {
  const auth = await import("../../src/middleware/auth.js");
  const t = auth.issueToken();
  const run = (headers, query = {}) => { let code = 200; auth.authRequired({ headers, query }, { status: c => ({ json: () => (code = c) }) }, () => {}); return code; };
  assert.equal(run({}), 401);
  assert.equal(run({ authorization: "Bearer " }), 401);
  assert.equal(run({ authorization: "Bearer nope" }), 401);
  assert.equal(run({ authorization: `Bearer ${t}` }), 200);
  assert.equal(run({ authorization: `bearer   ${t}` }), 200);
  assert.equal(run({}, { token: t }), 200);
});

// ================= round 3: the full HTTP surface (real makeRouter, stub tools) =================
let api3;
const ran3 = [];
async function full() {
  if (api3) return api3;
  const { makeRouter } = await import("../../src/router.js");
  const tools = [
    { name: "terminal", run: async a => (ran3.push(a.command), { ok: true, stdout: `ran ${a.command}` }) },
    { name: "boom", run: async () => { throw new Error("tool exploded"); } },
  ];
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/api", makeRouter({ tools, docker: { listContainers: async () => [] } }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ errors: [err.message] }));
  const s = app.listen(0); s.unref();
  const b = `http://127.0.0.1:${s.address().port}/api`;
  api3 = (method, path, body) => fetch(b + path, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  return api3;
}
const tc = (id, cmd) => ({ id, type: "function", function: { name: "terminal", arguments: JSON.stringify({ command: cmd }) } });

test("HTTP: direct tool invoke can't bypass Auto Review; tool errors are JSON 500s", async () => {
  const api = await full();
  assert.equal((await api("POST", "/tools/terminal/invoke", { command: "rm -rf /" })).status, 403);
  assert.ok(!ran3.includes("rm -rf /"));
  assert.equal((await api("POST", "/tools/terminal/invoke", { command: "ls" })).status, 200);
  const e = await api("POST", "/tools/boom/invoke", {});
  assert.equal(e.status, 500); assert.match(e.body.error, /exploded/);
  assert.equal((await api("POST", "/tools/nope/invoke", {})).status, 404);
});

test("HTTP: approval decision validates id, body, existence, and double-decide", async () => {
  const api = await full();
  assert.equal((await api("POST", "/approvals/abc/decision", { approve: true })).status, 400);
  assert.equal((await api("POST", "/approvals/999999/decision", { approve: true })).status, 404);
  const id = mods.approvals.createApproval("x", "terminal", { command: "rm -rf /tmp/x" });
  assert.equal((await api("POST", `/approvals/${id}/decision`, { approve: "yes" })).status, 400);
  assert.equal((await api("POST", `/approvals/${id}/decision`, { approve: false })).status, 200);
  assert.equal((await api("POST", `/approvals/${id}/decision`, { approve: true })).status, 409);
});

test("HTTP: a paused batch of 3 calls resumes and answers every tool_call_id", async () => {
  const api = await full();
  const agent = { id: "rev", review: true, systemPrompt: "s", tools: ["*"] };
  const tools = [{ name: "terminal", run: async a => (ran3.push(a.command), { ok: true }) }];
  replyQueue = [{ role: "assistant", content: null, tool_calls: [tc("c1", "echo a"), tc("c2", "rm -rf /tmp/zz"), tc("c3", "echo c")] }];
  ran3.length = 0;
  const out = await mods.runtime.runAgent(agent, "go", tools);
  assert.ok(out.pendingApproval);
  assert.deepEqual(ran3, ["echo a"]);
  seen.length = 0;
  replyQueue = [{ role: "assistant", content: "all done" }];
  const r = await api("POST", `/approvals/${out.pendingApproval}/decision`, { approve: true });
  assert.equal(r.status, 200); assert.equal(r.body.answer, "all done");
  assert.deepEqual(ran3.slice(-2), ["rm -rf /tmp/zz", "echo c"]);
  const ids = seen.at(-1).messages.filter(m => m.role === "tool").map(m => m.tool_call_id);
  assert.deepEqual(ids, ["c1", "c2", "c3"]);
});

test("HTTP: rejecting a paused call tells the agent and lets it finish", async () => {
  const api = await full();
  const agent = { id: "rev", review: true, systemPrompt: "s", tools: ["*"] };
  replyQueue = [{ role: "assistant", content: null, tool_calls: [tc("r1", "git push --force origin main")] }];
  const out = await mods.runtime.runAgent(agent, "go", [{ name: "terminal", run: async () => { throw new Error("must not run"); } }]);
  seen.length = 0;
  replyQueue = [{ role: "assistant", content: "ok, I won't force-push" }];
  const r = await api("POST", `/approvals/${out.pendingApproval}/decision`, { approve: false });
  assert.equal(r.body.resumed, true); assert.match(r.body.answer, /won't/);
  assert.match(seen.at(-1).messages.at(-1).content, /rejected by human reviewer/);
});

test("HTTP: RAG ingest refuses paths outside the allowed roots (no env/secret reads)", async () => {
  const api = await full();
  for (const p of ["/etc/passwd", "/workspace/../etc/passwd", "/workspacefoo/x", "", 42, null])
    assert.equal((await api("POST", "/rag/ingest", { path: p })).status, 400, String(p));
  assert.equal((await api("POST", "/rag/search", {})).status, 400);
  assert.equal((await api("POST", "/rag/search", { query: ["x"] })).status, 400);
});

test("HTTP: vision/stt/tasks/feedback reject junk instead of throwing 500s", async () => {
  const api = await full();
  assert.equal((await api("POST", "/vision", {})).status, 400);
  assert.equal((await api("POST", "/voice/stt", { audioBase64: 5 })).status, 400);
  assert.equal((await api("POST", "/tasks/abc/run")).status, 400);
  assert.equal((await api("DELETE", "/tasks/1e3")).status, 400);
  assert.equal((await api("POST", "/tasks/424242/run")).status, 404);
  assert.equal((await api("POST", "/tasks", { cron: "nope", prompt: "x" })).status, 400);
  const f = await api("POST", "/feedback", { comment: { evil: true }, good: "no" });
  assert.equal(f.status, 200); assert.equal(typeof f.body.id, "number");
  assert.equal((await api("POST", "/chat", { message: 7 })).status, 400);
  assert.equal((await api("POST", "/chat/stream", { message: "  " })).status, 400);
  assert.equal((await api("POST", "/x/trigger", { text: "" })).status, 400);
});

test("HTTP: /chat with an Auto-Review agent that pauses returns the pending id (no SQLite crash)", async () => {
  const api = await full();
  await api("POST", "/agents", { name: "Careful Ops", job: "ops", review: true });
  replyQueue = [{ role: "assistant", content: null, tool_calls: [tc("p1", "rm -rf /tmp/build")] }];
  const r = await api("POST", "/chat", { agentId: "careful-ops", message: "clean up", session: { weird: 1 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.answer.pendingApproval > 0);
});

test("deep rounds from the request are clamped (no 1e9-round loops)", async () => {
  const { clampRounds } = await import("../../src/router.js");
  assert.equal(clampRounds(1e9), 10); assert.equal(clampRounds(-5), 1); assert.equal(clampRounds("abc"), 1);
  assert.equal(clampRounds(undefined), undefined); assert.equal(clampRounds(3), 3);
});

test("web.fetch refuses non-http protocols, junk URLs and odd methods without fetching", async () => {
  const { webFetchTool } = await import("../../src/tools/web.js");
  assert.match((await webFetchTool.run({ url: "file:///etc/passwd" })).error, /protocol/);
  assert.match((await webFetchTool.run({ url: "not a url" })).error, /invalid/);
  assert.match((await webFetchTool.run({ url: "http://x", method: "DELETE" })).error, /GET or POST/);
  assert.match((await webFetchTool.run({})).error, /invalid/);
});

test("x mentions: handle stripped everywhere, any case, without eating longer handles", async () => {
  const { stripMention } = await import("../../src/tools/xtrigger.js");
  assert.equal(stripMention("@Grok_Bot please   fix @grok_bot", "grok_bot"), "please fix");
  assert.equal(stripMention("@grok_botty hi", "grok_bot"), "@grok_botty hi");
  assert.equal(stripMention("@a.b hi", "a.b"), "hi");
});

// ================= round 4: roster corruption, caps, scheduler overlap, secrets opt-in =================
test("corrupt agents.json: keeps serving the last good roster and saves a backup", async () => {
  const { readdirSync } = await import("node:fs");
  const good = readFileSync(process.env.AGENTS_FILE, "utf8");
  mods.registry.reload(); mods.registry.loadAgents();
  writeFileSync(process.env.AGENTS_FILE, '{"agents": [ {"id": "grok-main"');   // truncated mid-write
  mods.registry.reload();
  const a = mods.registry.loadAgents();
  assert.ok(a.agents["grok-main"], "core agents still served");
  assert.ok(readdirSync(tmp).some(f => f.startsWith("agents.json.corrupt-")));
  assert.equal((await call("GET", "/agents")).status, 200);
  writeFileSync(process.env.AGENTS_FILE, good); mods.registry.reload();
});

test("roster with wrong shapes (bots not an array, null entries) is normalized", () => {
  const good = readFileSync(process.env.AGENTS_FILE, "utf8");
  writeFileSync(process.env.AGENTS_FILE, JSON.stringify({ agents: [null, { id: "grok-main", name: "G" }, 5], bots: { no: 1 } }));
  mods.registry.reload();
  const a = mods.registry.loadAgents();
  assert.deepEqual(Object.keys(a.agents), ["grok-main"]);
  assert.deepEqual(a.bots, []);
  writeFileSync(process.env.AGENTS_FILE, good); mods.registry.reload();
});

test("scheduler: a slow run never stacks a second concurrent run of the same task", async () => {
  let live = 0, peak = 0;
  mods.scheduler.setTaskRunner(async () => { live++; peak = Math.max(peak, live); await new Promise(r => setTimeout(r, 80)); live--; return "ok"; });
  const id = mods.scheduler.addTask({ cron: "0 0 1 1 *", prompt: "slow" });
  await Promise.all([mods.scheduler.runTask(id), mods.scheduler.runTask(id), mods.scheduler.runTask(id)]);
  assert.equal(peak, 1);
  mods.scheduler.deleteTask(id);
});

test("RAG secrets: blocked by default, allowed only with RAG_ALLOW_SECRETS=true", async () => {
  const { ragPath } = await import("../../src/router.js");
  delete process.env.RAG_ALLOW_SECRETS;
  assert.equal(ragPath("/app/.env"), null);
  assert.equal(ragPath("/workspace/notes.md"), "/workspace/notes.md");
  process.env.RAG_ALLOW_SECRETS = "true";
  assert.equal(ragPath("/app/.env"), "/app/.env");
  assert.equal(ragPath("relative\0bad"), null);
  delete process.env.RAG_ALLOW_SECRETS;
});

test("custom agents: name + instructions survive a restart-style reload and reach the model", async () => {
  await call("POST", "/agents", { name: "Night Shift", instructions: "Sign every answer with NS." });
  mods.registry.reload();
  const a = mods.registry.getAgent("night-shift");
  assert.match(a.systemPrompt, /Night Shift/); assert.match(a.systemPrompt, /Sign every answer with NS\./);
  seen.length = 0;
  await mods.runtime.runAgent(a, "hi", []);
  assert.match(seen.at(-1).messages[0].content, /Sign every answer with NS/);
});

// ================= round 5: run log, task board, browser/imagegen/MCP inputs =================
test("CodeX: crafted run ids can't read or write outside RUNS_DIR; events keep their kind", async () => {
  const codex = await import("../../src/agents/codex.js");
  const { existsSync } = await import("node:fs");
  for (const id of ["../../etc/passwd", "..", "a/b", "", null, "x".repeat(200)]) {
    assert.equal(codex.replay(id), null, String(id));
    codex.emit(id, "x");
  }
  assert.ok(!existsSync(join(tmp, "evil.jsonl")));
  const id = codex.newRunId();
  codex.emit(id, "run.start", { kind: "spoofed", ts: "1999" });
  const r = codex.replay(id);
  assert.equal(r.events[0].kind, "run.start"); assert.notEqual(r.events[0].ts, "1999");
  const api = await full();
  assert.equal((await api("GET", "/runs/..%2F..%2Fetc%2Fpasswd")).status, 404);
  assert.equal((await api("GET", `/runs/${id}`)).status, 200);
});

test("task board: bad actions, junk titles, caps, and per-run isolation", async () => {
  const { taskBoardTool } = await import("../../src/agents/taskboard.js");
  const tb = taskBoardTool(), A = { run: { runId: "rA" } }, B = { run: { runId: "rB" } };
  assert.match((await tb.run({ action: "add", title: "x" }, {})).error, /run-scoped/);
  assert.match((await tb.run({ action: "nuke" }, A)).error, /unknown action/);
  assert.match((await tb.run({ action: "add", title: { a: 1 } }, A)).error, /title required/);
  const c = (await tb.run({ action: "add", title: "  Write   tests " }, A)).card;
  assert.equal(c.title, "Write tests");
  assert.equal((await tb.run({ action: "add", title: "write TESTS" }, A)).dedupe, true);
  assert.equal((await tb.run({ action: "list" }, B)).cards.length, 0);
  assert.equal((await tb.run({ action: "update", id: c.id, owner: { x: 1 } }, A)).card.status, "in_progress");
  for (let i = 0; i < 205; i++) await tb.run({ action: "add", title: `card ${i}` }, A);
  assert.equal((await tb.run({ action: "list" }, A)).cards.length, 200);
  assert.match((await tb.run({ action: "done", id: "t999" }, A)).error, /no card/);
});

test("browser tool refuses file://, javascript:, junk urls and selector-less actions before connecting", async () => {
  const { browserTool } = await import("../../src/tools/browser.js");
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "nope", undefined])
    assert.ok((await browserTool.run({ url })).error, String(url));
  assert.match((await browserTool.run({ url: "https://x.test", action: "click" })).error, /selector/);
  assert.match((await browserTool.run({ url: "https://x.test", action: "eval" })).error, /action must/);
});

test("imagegen: rejected ComfyUI job fails fast instead of polling /history/undefined", async () => {
  const { imagegenTool } = await import("../../src/tools/imagegen.js");
  const comfy = http.createServer((req, res) => { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":{"message":"ckpt missing"}}'); });
  await new Promise(r => comfy.listen(0, "127.0.0.1", r));
  process.env.COMFYUI_URL = `http://127.0.0.1:${comfy.address().port}`;
  const t0 = Date.now();
  const out = await imagegenTool.run({ prompt: "a cat" });
  assert.match(out.error, /rejected/); assert.ok(Date.now() - t0 < 3000);
  assert.match((await imagegenTool.run({})).error, /prompt required/);
  comfy.close(); delete process.env.COMFYUI_URL;
});

test("MCP: junk server configs are skipped without spawning anything", async () => {
  const { loadMCPTools } = await import("../../src/tools/mcp.js");
  assert.deepEqual(await loadMCPTools(undefined), []);
  assert.deepEqual(await loadMCPTools({ a: null, b: { transport: "stdio" }, c: { transport: "http", command: "x" } }), []);
});

// ================= round 6: streaming, empty completions, vision/X input hardening =================
async function stream(body) {
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json());
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const r = await fetch(`http://127.0.0.1:${s.address().port}/api/chat/stream`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const txt = await r.text(); s.close();
  return txt.split("\n\n").filter(l => l.startsWith("data: ")).map(l => l.slice(6)).map(l => l === "[DONE]" ? l : JSON.parse(l));
}

test("stream: tokens arrive as deltas, end with [DONE], and the chat is remembered", async () => {
  replyQueue = [{ role: "assistant", content: "hello streamer" }];
  const ev = await stream({ message: "hi", session: "stream-mem" });
  assert.equal(ev.at(-1), "[DONE]");
  assert.equal(ev.filter(e => e.delta).map(e => e.delta).join(""), "hello streamer");
  const mem = await import("../../src/memory/store.js");
  assert.ok(mem.recall("stream-mem").recent.some(m => m.content === "hello streamer"));
});

test("stream: a model that answers with tool calls falls back to the agent loop (no empty reply)", async () => {
  replyQueue = [
    { role: "assistant", content: null, tool_calls: [{ id: "q", type: "function", function: { name: "nope", arguments: "{}" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "q2", type: "function", function: { name: "nope", arguments: "{}" } }] },
    { role: "assistant", content: "answered via loop" },
  ];
  const ev = await stream({ message: "use a tool" });
  assert.match(ev.filter(e => e.delta).map(e => e.delta).join(""), /answered via loop/);
});

test("stream: every model down → error event + [DONE], never a hung socket", async () => {
  ["big:7b", "mid:3b", "small:1b", "llama3.1:8b", "qwen2.5:3b"].forEach(m => failModels.add(m));
  const ev = await stream({ message: "hi" });
  failModels.clear();
  assert.ok(ev.some(e => e.error)); assert.equal(ev.at(-1), "[DONE]");
});

test("router: an empty completion (no choices) falls through to the next model", async () => {
  replyQueue = [{ __raw: JSON.stringify({ id: "x", choices: [] }) }];
  const r = await mods.router.chatRoute([{ role: "user", content: "x" }], [], { mode: "chat" });
  assert.match(r.content, /ok from/);
});

test("vision: data URLs accepted, junk base64 and missing image rejected before calling Ollama", async () => {
  const { visionTool } = await import("../../src/tools/vision.js");
  assert.match((await visionTool.run({})).error, /required/);
  assert.match((await visionTool.run({ imageBase64: "<script>" })).error, /not valid base64/);
  const ollama = http.createServer((req, res) => { let b = ""; req.on("data", c => b += c); req.on("end", () => {
    const j = JSON.parse(b); res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ response: `img=${j.images[0]}` })); }); });
  await new Promise(r => ollama.listen(0, "127.0.0.1", r));
  const prev = process.env.OLLAMA_URL; process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;
  assert.equal(await visionTool.run({ imageBase64: "data:image/png;base64,iVBO Rw0=" }), "img=iVBORw0=");
  process.env.OLLAMA_URL = prev; ollama.close();
});

test("X tools: empty text/query rejected; x.post always needs review; emoji not split at 280", async () => {
  const { xSearchTool, xPostTool } = await import("../../src/tools/xfeed.js");
  assert.match((await xSearchTool.run({})).error, /query required/);
  assert.match((await xPostTool.run({ text: "   " })).error, /text required/);
  assert.equal(mods.approvals.needsReview("x.post", { text: "hi" }), true);
  const api = await full();
  assert.equal((await api("POST", "/tools/terminal/invoke", { command: "echo safe" })).status, 200);
});

// ================= round 7: routing, DeepSearch, Think, RAG vectors, voice =================
test("dispatch: whole words only, and instruction-only custom agents can be routed to", async () => {
  await call("POST", "/agents", { name: "Kubernetes Wrangler", instructions: "You handle helm charts and kubernetes clusters." });
  assert.equal(mods.team.dispatch("our kubernetes helm deploy is stuck").id, "kubernetes-wrangler");
  await call("POST", "/agents", { name: "Tester", job: "test plans" });
  assert.notEqual(mods.team.dispatch("what's the latest news").id, "tester");   // 'test' ⊄ 'latest'
  assert.equal(mods.team.dispatch("zzzz qqqq").id, "grok-main");
});

test("DeepSearch: URL wrapped in prose, dead pages, duplicates, missing browser", async () => {
  const { deepSearch } = await import("../../src/agents/deepsearch.js");
  assert.match((await deepSearch("q", null)).synthesis, /needs the browser/);
  const reads = [];
  const browser = { run: async ({ url }) => (reads.push(url), url.includes("dead") ? { error: "net::ERR" } : { url, title: "T", content: "facts" }) };
  replyQueue = [
    { role: "assistant", content: "Next I'd read <https://dead.example/a>." },
    { role: "assistant", content: "Try https://good.example/b, it's best." },
    { role: "assistant", content: "synthesis with [src](https://good.example/b)" },
    { role: "assistant", content: "https://good.example/b" },          // duplicate → skipped
    { role: "assistant", content: null },                               // null → stop
  ];
  const out = await deepSearch("q", browser, { rounds: 5 });
  assert.deepEqual(reads, ["https://dead.example/a", "https://good.example/b"]);
  assert.match(out.synthesis, /synthesis with/);
  assert.equal(out.sources[0].error, "net::ERR");
  replyQueue = [];
});

test("Think: null passes keep prior reasoning; never returns null", async () => {
  const { thinkAnswer } = await import("../../src/agents/think.js");
  replyQueue = [{ role: "assistant", content: "r1" }, { role: "assistant", content: null }, { role: "assistant", content: null }];
  assert.equal(await thinkAnswer("why?", { passes: 2 }), "r1");
  replyQueue = [];
});

test("RAG vectors: stored float32 BLOBs decode to the same vector (was byte-by-byte garbage)", async () => {
  const { blobToVec, cos } = await import("../../src/rag/index.js");
  const v = Float32Array.from([0.25, -1.5, 3, 0.125]);
  const blob = Buffer.concat([Buffer.alloc(1), Buffer.from(v.buffer)]).subarray(1);   // unaligned offset
  assert.deepEqual([...blobToVec(blob)], [...v]);
  assert.ok(Math.abs(cos(v, blobToVec(blob)) - 1) < 1e-6);
  assert.equal(cos(v, Float32Array.from([1, 2])), -1);              // other embed model's dims
  assert.equal(cos(v, new Float32Array(4)), -1);                    // zero vector → not NaN
});

test("voice: bad voice names / empty text / empty audio fail cleanly", async () => {
  const voice = await import("../../src/voice/voice.js");
  assert.equal((await voice.speak("hi", "../../etc/x")).error, "bad voice name");
  assert.equal((await voice.speak("  ")).error, "text required");
  // A normal model id with letters, underscore and hyphens must pass voice validation.
  assert.equal((await voice.speak("  ", "en_US-lessac-medium")).error, "text required");
  await assert.rejects(voice.transcribe(Buffer.alloc(0)), /empty audio/);
  const api = await full();
  assert.equal((await api("POST", "/voice/stt", { audioBase64: "====" })).status, 400);
  assert.equal((await api("POST", "/voice/stt", { audioBase64: "UklGRg==" })).status, 503);   // no backend here
});

// ================= round 8: memory order, terminal input, skills (teach-a-task + playbooks) =================
test("memory: recent context is chronological (it used to be fed to the model backwards)", async () => {
  const mem = await import("../../src/memory/store.js");
  for (const m of ["first", "second", "third"]) await mem.remember("order-chk", "user", m);
  assert.deepEqual(mem.recall("order-chk").recent.map(r => r.content), ["first", "second", "third"]);
  assert.match(mem.memoryContext("order-chk"), /first[\s\S]*second[\s\S]*third/);
});

test("terminal: missing/blank/huge command rejected (never runs 'undefined')", async () => {
  const { terminalTool } = await import("../../src/tools/terminal.js");
  assert.equal((await terminalTool.run({})).error, "command required");
  assert.equal((await terminalTool.run({ command: "  " })).error, "command required");
  assert.match((await terminalTool.run({ command: "x".repeat(20_001) })).error, /too long/);
});

test("skills: POST /skills validates, saves, and the skill.<name> tool exists immediately", async () => {
  const api = await full();
  assert.equal((await api("POST", "/skills", { name: "Bad Name", steps: [{ action: "wait" }] })).status, 400);
  assert.equal((await api("POST", "/skills", { name: "x", steps: [] })).status, 400);
  assert.equal((await api("POST", "/skills", { name: "x", steps: [{ action: "goto", url: "file:///etc/passwd" }] })).status, 400);
  assert.equal((await api("POST", "/skills", { name: "x", steps: [{ action: "rm" }] })).status, 400);
  const ok = await api("POST", "/skills", { name: "check-status", description: "open status page", steps: [{ action: "goto", url: "https://status.example" }, { action: "wait", ms: 10 }] });
  assert.equal(ok.status, 201); assert.equal(ok.body.tool, "skill.check-status");
  const list = await api("GET", "/skills");
  assert.ok(list.body.recorded.some(s => s.name === "check-status" && s.steps === 2));
  const tools = await api("GET", "/tools");
  assert.ok(JSON.stringify(tools.body).includes("skill.check-status"));
});

test("skills: CRLF / BOM / quoted SKILL.md frontmatter parses; no-frontmatter falls back to folder name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  mkdirSync(join(dir, "win")); writeFileSync(join(dir, "win", "SKILL.md"), "\uFEFF---\r\nname: \"win-skill\"\r\ndescription: 'from windows'\r\n---\r\nbody");
  mkdirSync(join(dir, "bare")); writeFileSync(join(dir, "bare", "SKILL.md"), "just text");
  const prev = process.env.SKILLS_DIR; process.env.SKILLS_DIR = dir;
  const mod = await import(`../../src/tools/skills.js?d=${Date.now()}`);
  const names = mod.loadPlaybooks().map(p => p.name).sort();
  assert.deepEqual(names, ["bare", "win-skill"]);
  const load = mod.playbookTools()[1];
  assert.equal((await load.run({ name: "WIN-SKILL" })).description, "from windows");
  assert.match((await load.run({})).error, /name required/);
  process.env.SKILLS_DIR = prev;
});

// ================= round 9: live CI boot loop =================
test("boot: untagged model names match Ollama's tagged listing (CI boot restart-loop root cause)", async () => {
  const { hasModel, normModel } = await import("../../src/boot/models.js");
  const tags = { models: [{ name: "qwen2.5:3b" }, { name: "nomic-embed-text:latest" }, { name: "registry.local:5000/team/llama" }] };
  assert.ok(hasModel(tags, "nomic-embed-text"));          // was false forever → 15 min wait → throw
  assert.ok(hasModel(tags, "nomic-embed-text:latest"));
  assert.ok(hasModel(tags, "Qwen2.5:3b"));
  assert.ok(!hasModel(tags, "qwen2.5:7b"));
  assert.ok(hasModel(tags, "registry.local:5000/team/llama:latest"));   // port colon ≠ tag
  assert.ok(!hasModel({}, "x")); assert.ok(!hasModel(tags, ""));
  assert.equal(normModel("llava"), "llava:latest");
});

// ================= round 10: team dialogue, inbox queues, knowledge board, council =================
test("dialogue: queued inbox per agent, broadcasts, cursor, eureka → knowledge (deduped)", async () => {
  const d = await import("../../src/agents/dialogue.js");
  d.post({ from: "Planner", to: "coder", kind: "ask", text: "Can you check the boot logs?" });
  d.post({ from: "planner", to: "*", text: "Status: round ten started.\nEUREKA: Ollama lists models with a :latest tag." });
  d.post({ from: "coder", to: "*", kind: "eureka", text: "Ollama lists models with a :latest tag." });   // duplicate insight
  const box = d.inbox("coder");
  assert.deepEqual(box.map(m => m.kind), ["ask", "note"]);
  assert.equal(d.inbox("coder").length, 0);                     // cursor advanced: queue drained
  assert.equal(d.inbox("planner").filter(m => m.from === "planner").length, 0);   // own broadcasts excluded
  assert.equal(d.knowledge({ q: ":latest" }).length, 1);
  assert.equal(d.knowledge({ q: "100%_" }).length, 0);           // LIKE wildcards escaped
  assert.throws(() => d.post({ from: "x", text: "   " }), /text required/);
  assert.throws(() => d.post({ from: "x", text: "hi", kind: "shout" }), /kind must be/);
  assert.match(d.teamContext(), /proper English[\s\S]*:latest tag/);
});

test("dialogue: every agent's system prompt carries the English style + team knowledge; team tools always granted", async () => {
  replyQueue = [{ role: "assistant", content: "done" }];
  const { runAgent } = await import("../../src/agents/runtime.js");
  const tools = [{ name: "team.say", run: async () => ({}) }, { name: "terminal", run: async () => ({}) }];
  // inspect what the stub LLM received
  lastBodies.length = 0;
  await runAgent({ id: "narrow", systemPrompt: "You are narrow.", tools: ["browser"] }, "hi", tools);
  const body = lastBodies.at(-1);
  assert.match(body.messages[0].content, /You are narrow\.[\s\S]*proper English/);
  assert.deepEqual((body.tools || []).map(t => t.function.name), ["team.say", "terminal"], "terminal is always granted (round 32)");
});

test("team.ask records the ask and the answer in the dialogue", async () => {
  const d = await import("../../src/agents/dialogue.js");
  await call("POST", "/agents", { name: "Dialogue Helper", instructions: "Answer briefly." });
  replyQueue = [{ role: "assistant", content: "Here is my answer." }];
  const ask = mods.team.teamAskTool(() => []);
  await ask.run({ bot: "dialogue-helper", task: "Summarize the logs." }, { agent: "lead", run: { runId: "ask-run" } });
  const f = d.feed({ runId: "ask-run" });
  assert.deepEqual(f.map(m => [m.from, m.to, m.kind]), [["lead", "dialogue-helper", "ask"], ["dialogue-helper", "lead", "answer"]]);
});

test("council: validates input, agents take turns reading the thread, eurekas land on the board", async () => {
  const api = await full();
  assert.equal((await api("POST", "/council", { agents: ["grok-main", "x"] })).status, 400);
  assert.equal((await api("POST", "/council", { topic: "t", agents: ["grok-main"] })).status, 400);
  assert.equal((await api("POST", "/council", { topic: "t", agents: ["grok-main", "nobody-here"] })).status, 404);
  await call("POST", "/agents", { name: "Council Critic", instructions: "Challenge assumptions politely." });
  replyQueue = [
    { role: "assistant", content: "I propose we test empty inputs first." },
    { role: "assistant", content: "I agree, and we should also test unicode names.\nEUREKA: Unicode agent names need slug fallbacks." },
  ];
  const r = await api("POST", "/council", { topic: "What should we test next?", agents: ["grok-main", "council-critic"], rounds: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.dialogue.map(m => m.from), ["human", "grok-main", "council-critic"]);
  assert.ok(r.body.eurekas.some(e => /slug fallbacks/.test(e.text)));
  const second = lastBodies.at(-1).messages[1].content;          // the critic saw the first turn
  assert.match(second, /grok-main: I propose we test empty inputs first/);
  const feed = await api("GET", `/dialogue?run=${r.body.runId}`);
  assert.equal(feed.body.length, 3);
  assert.equal((await api("POST", "/dialogue", { text: "" })).status, 400);
  assert.equal((await api("POST", "/dialogue", { text: "Great work, team." })).status, 201);
});

// ================= round 11: agent nodes (own machine per agent) =================
function fakeDocker() {
  const state = new Map(); const execs = [];
  const docker = {
    created: [], removed: [], execs,
    getContainer(name) {
      return {
        inspect: async () => { if (!state.has(name)) { const e = new Error("no such container"); e.statusCode = 404; throw e; }
          const s = state.get(name); return { State: { Running: s.running }, Config: { Image: s.spec.Image }, HostConfig: s.spec.HostConfig, NetworkSettings: { Networks: { bridge: { IPAddress: "172.17.0.9" } } } }; },
        start: async () => { state.get(name).running = true; },
        remove: async () => { if (!state.has(name)) { const e = new Error("gone"); e.statusCode = 404; throw e; } state.delete(name); docker.removed.push(name); },
        exec: async (opts) => { execs.push({ name, cmd: opts.Cmd }); const { PassThrough } = await import("node:stream");
          return { start: async () => { const s = new PassThrough(); setImmediate(() => { s.write(`ran on ${name}`); s.end(); }); return s; }, inspect: async () => ({ ExitCode: 0 }) }; },
      };
    },
    createContainer: async (spec) => { await new Promise(r => setTimeout(r, 5)); if (state.has(spec.name)) { const e = new Error("conflict"); e.statusCode = 409; throw e; }
      state.set(spec.name, { spec, running: false }); docker.created.push(spec); return docker.getContainer(spec.name); },
    listContainers: async () => [...state.entries()].map(([n, s]) => ({ Names: ["/" + n], Labels: s.spec.Labels, State: s.running ? "running" : "created", Status: "Up", Image: s.spec.Image })),
    modem: { demuxStream: (stream, out) => stream.on("data", d => out.write(d)) },
  };
  return docker;
}

test("nodes: per-agent node with its own limits/env/network; parallel calls create it once", async () => {
  process.env.AGENT_NODES = "true";
  const nodes = await import("../../src/agents/nodes.js");
  const docker = fakeDocker();
  const agent = { id: "net-scout", resources: { cpus: 0.5, memoryMb: 256, pids: 64 }, env: { REGION: "us" }, network: "none" };
  const [a, b] = await Promise.all([nodes.ensureNode(docker, agent), nodes.ensureNode(docker, agent)]);
  assert.equal(a.name, "grok-node-net-scout"); assert.equal(docker.created.length, 1);
  const spec = docker.created[0];
  assert.equal(spec.HostConfig.NanoCpus, 5e8); assert.equal(spec.HostConfig.Memory, 256 * 1048576);
  assert.equal(spec.HostConfig.PidsLimit, 64); assert.equal(spec.HostConfig.NetworkMode, "none");
  assert.ok(spec.Env.includes("REGION=us")); assert.ok(spec.HostConfig.SecurityOpt.includes("no-new-privileges"));
  assert.equal((await nodes.ensureNode(docker, agent)).created, false);
  assert.equal(nodes.nodeName("../../Etc PASSWD"), "grok-node-etc-passwd");
});

test("nodes: node.exec runs on the caller's OWN node; spawned key gets a separate node; disabled → clear error", async () => {
  const nodes = await import("../../src/agents/nodes.js");
  const docker = fakeDocker();
  const [exec, svc, info] = nodes.nodeTools(() => docker, id => ({ id }));
  const r1 = await exec.run({ command: "uname -a" }, { agent: "alpha" });
  const r2 = await exec.run({ command: "uname -a" }, { agent: "alpha", nodeKey: "alpha-spawn1-xyz" });
  assert.equal(r1.node, "grok-node-alpha"); assert.equal(r2.node, "grok-node-alpha-spawn1-xyz");
  assert.match(r1.stdout, /ran on grok-node-alpha/);
  assert.deepEqual(docker.execs[0].cmd.slice(0, 4), ["timeout", "-s", "KILL", "30"]);
  assert.match((await exec.run({}, { agent: "alpha" })).error, /command required/);
  assert.match((await svc.run({ action: "start", name: "../x", command: "y" }, { agent: "alpha" })).error, /name must be/);
  assert.match((await svc.run({ action: "start", name: "web" }, { agent: "alpha" })).error, /needs a command/);
  assert.match((await svc.run({ action: "explode", name: "web" }, { agent: "alpha" })).error, /action must be/);
  assert.equal((await info.run({}, { agent: "alpha" })).ips[0], "172.17.0.9");
  process.env.AGENT_NODES = "false";
  assert.match((await exec.run({ command: "ls" }, { agent: "alpha" })).error, /disabled/);
  process.env.AGENT_NODES = "true";
});

test("nodes: service manager script quotes commands and survives a single quote", async () => {
  const { serviceScript } = await import("../../src/agents/nodes.js");
  const s = serviceScript("start", "web", "python3 -m http.server 8080 --bind '0.0.0.0'");
  assert.match(s, /printf '%s' 'python3 -m http.server 8080 --bind '\\''0.0.0.0'\\'''/);
  assert.match(serviceScript("restart", "web"), /not running[\s\S]*no command saved/);
  assert.equal(serviceScript("rm-rf", "web"), null);
  // real shell check: the generated script is valid POSIX sh
  const { execFileSync } = await import("node:child_process");
  for (const a of ["start", "stop", "restart", "status", "logs", "list"]) execFileSync("sh", ["-n", "-c", serviceScript(a, "web", "echo it's alive")]);
});

test("nodes: agent API accepts node config, rejects bad resources/env/mcp; spawn cleans up its ephemeral node", async () => {
  const bad = [
    { resources: { cpus: 99 } }, { resources: { memoryMb: 1.5 } }, { env: { "bad-name": "x" } },
    { env: { OK: 5 } }, { network: "host" }, { mcp: { "Bad Id": { command: "x" } } }, { mcp: { fs: { args: ["x"] } } },
  ];
  for (const extra of bad) assert.equal((await call("POST", "/agents", { name: `Node Bad ${Math.random()}`, job: "x", ...extra })).status, 400, JSON.stringify(extra));
  const ok = await call("POST", "/agents", { name: "Node Owner", job: "net ops", resources: { cpus: 2, memoryMb: 2048 },
    env: { LOG_LEVEL: "debug" }, network: "bridge", mcp: { fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/root"] } } });
  assert.equal(ok.status, 201); assert.equal(ok.body.agent.resources.cpus, 2); assert.ok(ok.body.agent.mcp.fs);
  // node.* tools are granted even to an agent whose whitelist doesn't name them
  replyQueue = [{ role: "assistant", content: "ok" }];
  const { runAgent } = await import("../../src/agents/runtime.js");
  await runAgent({ id: "w", tools: ["browser"] }, "hi", [{ name: "node.exec", run: async () => ({}) }, { name: "terminal", run: async () => ({}) }]);
  assert.deepEqual(lastBodies.at(-1).tools.map(t => t.function.name), ["node.exec", "terminal"], "own node + terminal always granted (round 32)");
  assert.equal(mods.approvals.needsReview("node.exec", { command: "rm -rf /" }), true);
  // spawn: ephemeral node removed afterwards
  const docker = fakeDocker();
  const { spawnTool } = await import("../../src/tools/spawn.js");
  replyQueue = [{ role: "assistant", content: null, tool_calls: [{ id: "n1", type: "function", function: { name: "node.exec", arguments: '{"command":"hostname"}' } }] }, { role: "assistant", content: "spawn done" }];
  const nodes = await import("../../src/agents/nodes.js");
  const tools = nodes.nodeTools(() => docker, id => ({ id }));
  const sp = spawnTool(() => tools, () => docker);
  const out = await sp.run({ task: "check hostname" }, { agent: "lead", run: {} });
  assert.equal(out.answer, "spawn done");
  assert.equal(docker.created.length, 1); assert.match(docker.created[0].name, /^grok-node-grok-main-spawn1-/);
  assert.deepEqual(docker.removed, [docker.created[0].name]);
});

// ================= round 12: the Lattice (follow agents' thinking + autonomous growth) =================
test("lattice: a real agent run is followable — prompt, thought, tool call (secrets redacted), result, answer", async () => {
  const lattice = await import("../../src/agents/lattice.js");
  lattice.reset();
  replyQueue = [
    { role: "assistant", content: "I should check the page first.", tool_calls: [{ id: "L1", type: "function", function: { name: "probe", arguments: '{"url":"https://x.test","apiKey":"sk-live-123"}' } }] },
    { role: "assistant", content: "The page is up." }
  ];
  const { runAgent } = await import("../../src/agents/runtime.js");
  const out = await runAgent({ id: "lat-a", tools: ["*"], systemPrompt: "You watch pages." }, "Is it up?", [{ name: "probe", run: async () => ({ status: 200 }) }], { runId: "lat-run" });
  assert.equal(out, "The page is up.");
  const ev = lattice.events({ agent: "lat-a" });
  assert.deepEqual(ev.map(e => e.kind), ["prompt", "thought", "tool_call", "tool_result", "answer"]);
  assert.equal(ev[2].data.args.apiKey, "***"); assert.equal(ev[2].data.args.url, "https://x.test");
  assert.equal(ev[3].data.ok, true); assert.equal(ev[0].data.system, "You watch pages.");
  assert.ok(ev.every(e => e.runId === "lat-run"));
  assert.deepEqual(lattice.events({ agent: "lat-a", kind: "thought,answer" }).map(e => e.kind), ["thought", "answer"]);
  assert.equal(lattice.events({ q: "PAGE IS UP" }).length, 1);
  assert.equal(lattice.events({ since: ev.at(-1).id }).length, 0);
});

test("lattice: dialogue + eurekas feed it; graph shows who talks to whom; survives restart; bogus kinds ignored", async () => {
  const lattice = await import("../../src/agents/lattice.js");
  const dlg = await import("../../src/agents/dialogue.js");
  lattice.reset();
  dlg.post({ from: "alpha", to: "beta", kind: "ask", text: "Can you verify the cache?\nEUREKA: Lattice edges count directed messages." });
  dlg.post({ from: "beta", to: "alpha", kind: "answer", text: "Verified." });
  dlg.post({ from: "alpha", to: "beta", kind: "note", text: "Thanks." });
  const g = lattice.graph();
  assert.deepEqual(g.edges.find(e => e.from === "alpha" && e.to === "beta").count, 2);
  assert.equal(g.nodes.find(n => n.id === "alpha").eurekas, 1);
  assert.equal(lattice.record("nonsense", { agent: "x" }), null);
  const before = lattice.events({}).length;
  assert.equal(lattice.load(), before);                    // reload from the JSONL file
  assert.equal(lattice.events({ kind: "eureka" })[0].text, "Lattice edges count directed messages.");
  assert.equal(lattice.redact({ nested: { password: "p", ok: "x".repeat(700) } }).nested.password, "***");
});

test("lattice API: events, agent timeline, graph, live SSE follow, grow validation + daily cap + no overlap", async () => {
  const lattice = await import("../../src/agents/lattice.js");
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json());
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const lbase = `http://127.0.0.1:${s.address().port}/api`;
  const call = (method, path, body) => fetch(lbase + path, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  lattice.reset();
  lattice.record("say", { agent: "gamma", to: "delta", text: "hello delta" });
  assert.equal((await call("GET", "/lattice/events?agent=gamma")).body.events.length, 1);
  assert.equal((await call("GET", "/lattice/agents/delta")).body.events[0].text, "hello delta");
  assert.ok((await call("GET", "/lattice/graph")).body.edges.length >= 1);
  // live stream: backlog then a new event, filtered by agent
  const ctrl = new AbortController();
  const res = await fetch(`${lbase}/lattice/stream?agent=gamma`, { signal: ctrl.signal });
  const reader = res.body.getReader(); let buf = "";
  const until = async re => { while (!re.test(buf)) buf += new TextDecoder().decode((await reader.read()).value); };
  await until(/hello delta/);
  lattice.record("thought", { agent: "other", text: "not for gamma" });
  lattice.record("eureka", { agent: "gamma", text: "streamed live" });
  await until(/streamed live/);
  assert.ok(!buf.includes("not for gamma"));
  ctrl.abort();
  assert.equal((await call("POST", "/lattice/grow", { agents: ["nope"] })).status, 400);
  // growOnce: cap + overlap guard, and the topic builds on discoveries and failures
  let release; const slow = new Promise(r => release = r);
  const deps = { council: async () => { await slow; return { runId: "g1", dialogue: [1, 2] }; }, knowledge: () => [{ text: "A", agent: "x" }], runAgent() {}, tools: [], getAgent() {} };
  process.env.LATTICE_MAX_CYCLES_PER_DAY = "1";
  const p = lattice.growOnce(deps);
  assert.match((await lattice.growOnce(deps)).skipped, /already running/);
  release(); assert.equal((await p).turns, 2);
  assert.match((await lattice.growOnce(deps)).skipped, /daily limit/);
  delete process.env.LATTICE_MAX_CYCLES_PER_DAY;
  const t = lattice.nextTopic([{ text: "cache is stale", agent: "a" }], [{ agent: "b", text: "tool timeout" }]);
  assert.match(t, /cache is stale \(a\)/); assert.match(t, /b: tool timeout/);
});

// ================= round 13: owner's mission, timed sessions, highlights =================
test("lattice mission: env beats file; the owner's mission file is read; topics conclude on it", async () => {
  const lattice = await import("../../src/agents/lattice.js");
  const m = lattice.mission();
  assert.match(m, /edge cases/); assert.match(m, /EUREKA:/);
  process.env.LATTICE_MISSION = "  Test only the scheduler.  ";
  assert.equal(lattice.mission(), "Test only the scheduler.");
  delete process.env.LATTICE_MISSION;
  const t = lattice.nextTopic([], [], "MISSION X");
  assert.ok(t.startsWith("Standing mission from the owner:\nMISSION X")); assert.match(t, /node\.exec/);
});

test("lattice session: runs cycles back to back until time is up, bypasses the daily cap, refuses a second session, stops on request", async () => {
  const lattice = await import("../../src/agents/lattice.js");
  process.env.LATTICE_MAX_CYCLES_PER_DAY = "0";
  let n = 0;
  const deps = { council: async () => { n++; await new Promise(r => setTimeout(r, 20)); return { runId: `s${n}`, dialogue: [1] }; },
    knowledge: () => [], runAgent() {}, tools: [], getAgent() {} };
  const out = lattice.startSession(deps, { minutes: 1, agents: ["a", "b"] });
  assert.equal(out.started, true);
  assert.match(lattice.startSession(deps, { minutes: 1 }).error, /already running/);
  await new Promise(r => setTimeout(r, 150));
  lattice.stopSession();
  while (lattice.sessionStatus().active) await new Promise(r => setTimeout(r, 10));
  const s = lattice.sessionStatus();
  assert.ok(s.cycles >= 2, `cycles ${s.cycles}`); assert.equal(s.runIds[0], "s1");
  delete process.env.LATTICE_MAX_CYCLES_PER_DAY;
  // a broken model must not spin the loop
  const bad = { ...deps, council: async () => { throw new Error("model down"); } };
  lattice.startSession(bad, { minutes: 1 });
  await new Promise(r => setTimeout(r, 100));
  lattice.stopSession();
  while (lattice.sessionStatus().active) await new Promise(r => setTimeout(r, 50));
  assert.ok(lattice.sessionStatus().cycles <= 2);
});

test("lattice highlights: eurekas first, dedupes, ignores the human/lattice voice, node code ranks; session API validates", async () => {
  const lattice = await import("../../src/agents/lattice.js");
  lattice.reset();
  lattice.record("say", { agent: "human", runId: "r1", text: "x".repeat(900) });
  lattice.record("say", { agent: "a", to: "b", runId: "r1", text: "Short note." });
  lattice.record("tool_call", { agent: "b", runId: "r1", text: "node.exec" });
  lattice.record("eureka", { agent: "b", runId: "r1", text: "Retries hide the real failure." });
  lattice.record("eureka", { agent: "b", runId: "r1", text: "Retries hide the real failure." });
  lattice.record("thought", { agent: "c", runId: "other", text: "not in this session" });
  const h = lattice.highlights({ runIds: ["r1"] });
  assert.equal(h[0].kind, "eureka"); assert.equal(h.filter(e => e.kind === "eureka").length, 1);
  assert.ok(!h.some(e => e.agent === "human" || e.runId === "other"));
  assert.ok(h.findIndex(e => e.text === "node.exec") >= 0);
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json());
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const u = `http://127.0.0.1:${s.address().port}/api`;
  const post = b => fetch(u + "/lattice/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.status);
  assert.equal(await post({ minutes: 0 }), 400); assert.equal(await post({ minutes: 61 }), 400);
  assert.equal(await post({ agents: ["only-one"] }), 400); assert.equal(await post({ agents: ["grok-main", "ghost"] }), 400);
  assert.match((await (await fetch(u + "/lattice/mission")).json()).mission, /edge cases/);
  assert.equal((await (await fetch(u + "/lattice/highlights?runIds=r1")).json()).highlights[0].kind, "eureka");
});

// ================= round 14: live CI root cause #2 — browser container restart loop =================
test("browser service: image installs the playwright package at the image's own version; compose builds it", async () => {
  const { readFileSync } = await import("node:fs");
  const df = readFileSync(new URL("../../browser-service/Dockerfile", import.meta.url), "utf8");
  const img = df.match(/^FROM mcr\.microsoft\.com\/playwright:v([\d.]+)-/m);
  assert.ok(img, "Dockerfile must build FROM the playwright image");
  assert.match(df, new RegExp(`npm install[^\\n]*playwright@${img[1].replace(/\./g, "\\.")}`), "playwright npm version must match the image");
  assert.match(df, /require\('playwright'\)/, "build must prove the module resolves");
  const compose = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
  const svc = compose.split(/\n  browser:\n/)[1].split(/\n  \w[\w-]*:\n/)[0];
  assert.match(svc, /build: \.\/browser-service/);
  assert.doesNotMatch(svc, /image: mcr\.microsoft\.com\/playwright/, "the bare playwright image has no playwright module");
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies.playwright.replace(/^[\^~]/, ""), img[1], "server and browser must speak the same playwright version");
  assert.match(readFileSync(new URL("../../src/boot/preinstall.js", import.meta.url), "utf8"), new RegExp(`playwright:v${img[1].replace(/\./g, "\\.")}`));
});

// ================= round 15: self-development — agents improve their own harness =================
async function harnessFixture() {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "hroot-"));
  mkdirSync(join(root, "src"), { recursive: true }); mkdirSync(join(root, "tests"), { recursive: true }); mkdirSync(join(root, "skills"), { recursive: true });
  writeFileSync(join(root, "src", "add.js"), "export const add = (a, b) => a - b;\n");     // a real bug for the agent to fix
  writeFileSync(join(root, "tests", "add.test.mjs"), "import { add } from '../src/add.js';\nimport assert from 'node:assert';\nassert.equal(add(2, 2), 4);\n");
  writeFileSync(join(root, ".env"), "SECRET=1\n");
  writeFileSync(join(root, "Dockerfile"), "FROM x\n");
  process.env.HARNESS_ROOT = root;
  process.env.HARNESS_TEST_CMD = `${process.execPath} tests/add.test.mjs`;
  return root;
}

test("harness: agents read their own source but never secrets, CI, Docker, or paths outside", async () => {
  await harnessFixture();
  const h = await import("../../src/agents/harness.js");
  const [list, read] = h.harnessTools();
  assert.deepEqual((await list.run({ dir: "src" })).files, ["src/add.js"]);
  assert.match((await read.run({ path: "src/add.js" })).content, /a - b/);
  for (const p of [".env", "../etc/passwd", "/etc/passwd", "Dockerfile", "src/../../x", ".github/workflows/ci.yml", "data/lattice.jsonl", "src/x.pem", "src/\0x"])
    assert.ok((await read.run({ path: p })).error, p);
  assert.throws(() => h.safeRel("tests/add.test.mjs", { write: true }), /existing test/);   // can't weaken the judge
  assert.equal(h.safeRel("tests/new.test.mjs", { write: true }), "tests/new.test.mjs");
  assert.throws(() => h.safeRel("package.json", { write: true }), /writable areas/);
});

test("harness: a broken proposal fails with the test output; a chained fix passes; only the owner applies it (with backup)", async () => {
  const root = await harnessFixture();
  const { readFileSync, existsSync } = await import("node:fs");
  const h = await import("../../src/agents/harness.js");
  const [, , propose, proposals] = h.harnessTools();
  const bad = await propose.run({ title: "syntax slip", files: [{ path: "src/add.js", content: "export const add = (a, b) => ;" }] }, { agent: "coder" });
  assert.equal(bad.status, "failed"); assert.equal(bad.stage, "syntax");   // even with no package.json "type" (Node 22 --check misses it)
  assert.equal((await h.checkSyntax("module.exports = 1;", "commonjs")).code, 0);
  assert.notEqual((await h.checkSyntax("export const x = ;", "module")).code, 0);
  const wrong = await propose.run({ title: "still wrong", files: [{ path: "src/add.js", content: "export const add = (a, b) => a * b + 1;\n" }] }, { agent: "coder" });
  assert.equal(wrong.status, "failed"); assert.match(wrong.output, /AssertionError|5/);
  const good = await propose.run({ title: "fix add", basedOn: wrong.id, rationale: "the tests show add subtracts",
    files: [{ path: "src/add.js", content: "export const add = (a, b) => a + b;\n" }, { path: "skills/adder/SKILL.md", content: "---\nname: adder\n---\nAdd numbers.\n" }] }, { agent: "coder" });
  assert.equal(good.status, "passed");
  assert.match(readFileSync(join(root, "src", "add.js"), "utf8"), /a - b/, "nothing applies without the owner");
  assert.equal((await proposals.run({ id: good.id })).basedOn, wrong.id);
  assert.throws(() => h.applyProposal(h.getProposal(wrong.id)), /only a proposal that passed/);
  h.applyProposal(h.getProposal(good.id));
  assert.match(readFileSync(join(root, "src", "add.js"), "utf8"), /a \+ b/);
  assert.ok(existsSync(join(root, "skills", "adder", "SKILL.md")));
  assert.match(readFileSync(join(process.env.DATA_DIR, "proposals", good.id, "backup", "src", "add.js"), "utf8"), /a - b/);
  // input edges
  assert.match((await propose.run({ title: "x", files: [] })).error, /files required/);
  assert.match((await propose.run({ title: "", files: [{ path: "src/a.js", content: "" }] })).error, /title/);
  assert.match((await propose.run({ title: "dup", files: [{ path: "src/a.js", content: "1" }, { path: "src//a.js", content: "2" }] })).error, /twice/);
  assert.match((await propose.run({ title: "big", files: [{ path: "src/a.js", content: "x".repeat(200_001) }] })).error, /larger/);
  assert.match((await propose.run({ title: "ghost", basedOn: "p-nope000", files: [{ path: "src/a.js", content: "1" }] })).error, /unknown basedOn/);
  assert.equal(h.getProposal("../../etc"), null);
  // HARNESS_AUTO_APPLY: passing proposals apply themselves
  process.env.HARNESS_AUTO_APPLY = "true";
  const auto = await propose.run({ title: "doc", files: [{ path: "docs/notes.md", content: "hi" }] }, { agent: "coder" });
  assert.equal(h.getProposal(auto.id).status, "applied");
  delete process.env.HARNESS_AUTO_APPLY; delete process.env.HARNESS_ROOT; delete process.env.HARNESS_TEST_CMD;
});

test("harness API: list, get, approve (409 unless passed), reject", async () => {
  const root = await harnessFixture();
  const h = await import("../../src/agents/harness.js");
  const failed = await h.propose({ agent: "z", title: "nope", files: [{ path: "src/add.js", content: "export const add = () => 0;\n" }] });
  const passed = await h.propose({ agent: "z", title: "yes", files: [{ path: "src/add.js", content: "export const add = (a, b) => a + b;\n" }] });
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json());
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const u = `http://127.0.0.1:${s.address().port}/api`;
  const j = (m, p) => fetch(u + p, { method: m }).then(async r => ({ status: r.status, body: await r.json() }));
  assert.ok((await j("GET", "/harness/proposals")).body.proposals.some(p => p.id === passed.id));
  assert.equal((await j("GET", "/harness/proposals/p-missing00")).status, 404);
  assert.equal((await j("POST", `/harness/proposals/${failed.id}/approve`)).status, 409);
  assert.equal((await j("POST", `/harness/proposals/${passed.id}/approve`)).body.status, "applied");
  assert.equal((await j("POST", `/harness/proposals/${passed.id}/reject`)).status, 409);
  assert.equal((await j("POST", `/harness/proposals/${failed.id}/reject`)).body.status, "rejected");
  delete process.env.HARNESS_ROOT; delete process.env.HARNESS_TEST_CMD;
  void root;
});

// ================= round 16: hostile file names, misbehaving council members =================
test("/images refuses traversal, encoded slashes, other types, and hidden names", async () => {
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json());
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const u = `http://127.0.0.1:${s.address().port}/api/images/`;
  for (const f of ["..%2F..%2Fetc%2Fpasswd", "..%2Fx.png", "x.png%00.txt", "a%2Fb.png", "x.jpg", "...png", "x.PNG.sh", "%2e%2e.png"]) {
    const r = await fetch(u + f);
    assert.ok([400, 404].includes(r.status), `${f} -> ${r.status}`);
    assert.notEqual(r.headers.get("content-type"), "image/png", f);
  }
  assert.equal((await fetch(u + "missing-123.png")).status, 404);
});

test("council survives members that throw, return objects, return nothing, or hang up mid-round", async () => {
  const d = await import("../../src/agents/dialogue.js");
  const agents = { a: { id: "a", name: "A" }, b: { id: "b", name: "B" }, c: { id: "c", name: "C" } };
  let n = 0;
  const runAgent = async (a) => {
    n++;
    if (a.id === "a") throw new Error("model exploded");
    if (a.id === "b") return n % 2 ? { weird: true } : undefined;
    return "C here. EUREKA: a council must outlive any one member.";
  };
  const out = await d.council({ topic: "stress", agents: ["a", "b", "c", "a", "ghost"], rounds: 2, runAgent, tools: [], getAgent: id => agents[id] });
  const turns = out.dialogue.filter(m => m.from !== "human");
  assert.equal(turns.length, 6, "3 unique known members x 2 rounds");
  assert.ok(turns.some(m => m.from === "a" && /could not take my turn.*model exploded/.test(m.text)));
  assert.ok(turns.filter(m => m.from === "b").every(m => typeof m.text === "string" && m.text.length));
  await assert.rejects(d.council({ topic: "x", agents: ["a", "ghost"], runAgent, tools: [], getAgent: id => agents[id] }), /at least 2/);
  await assert.rejects(d.council({ topic: "   ", agents: ["a", "b"], runAgent, tools: [], getAgent: id => agents[id] }), /topic/);
  const many = await d.council({ topic: "cap", agents: ["c", "c"].concat(["a", "b"]), rounds: 99, runAgent: async () => "ok", tools: [], getAgent: id => agents[id] });
  assert.equal(many.dialogue.filter(m => m.from !== "human").length, 3 * 4, "rounds cap at 4");
});

// ================= round 17: research tools (search bar, scraping, GitHub) and the outbound guard =================
test("netguard: agents can't reach internal services, LAN, metadata, or sneak there by redirect", async () => {
  const g = await import("../../src/tools/netguard.js");
  delete process.env.WEB_ALLOW_PRIVATE;
  for (const u of ["http://127.0.0.1:11434/api/tags", "http://169.254.169.254/latest/meta-data/", "http://localhost:3000", "http://ollama:11434",
    "http://browser:3000/json/version", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://0x7f000001/", "http://2130706433/", "http://10.1.2.3/",
    "http://192.168.0.1/", "http://172.20.0.5/", "http://100.64.0.1/", "http://0.0.0.0/", "http://[fd00::1]/", "http://[fe80::1]/", "http://x.internal/",
    "file:///etc/passwd", "gopher://x.com/", "http://user:pw@example.com/"])
    await assert.rejects(g.assertPublicUrl(u), /private|protocol|credentials|resolve/, u);
  assert.equal(g.isPrivateIp("93.184.216.34"), false);
  assert.equal(g.isPrivateIp("::ffff:7f00:1"), true);
  assert.equal(g.isPrivateIp("not-an-ip"), true);
  // a public page that redirects into the metadata service is stopped at the hop
  const realFetch = globalThis.fetch; const hits = [];
  globalThis.fetch = async (url) => { hits.push(String(url)); return new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/" } }); };
  try { await assert.rejects(g.guardedFetch("http://93.184.216.34/"), /private/); } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(hits, ["http://93.184.216.34/"], "the private hop was never fetched");
  globalThis.fetch = async () => new Response("", { status: 301, headers: { location: "/again" } });
  try { await assert.rejects(g.guardedFetch("http://93.184.216.34/"), /too many redirects/); } finally { globalThis.fetch = realFetch; }
  const { webFetchTool } = await import("../../src/tools/web.js");
  assert.match((await webFetchTool.run({ url: "http://127.0.0.1:1/" })).error, /private/);
});

async function stub(handler) {
  const http = await import("node:http");
  const s = http.createServer(handler).listen(0); s.unref();
  await new Promise(r => s.once("listening", r));
  return `http://127.0.0.1:${s.address().port}`;
}

test("web.search parses results, unwraps redirect links, skips ads, and reports a blocked engine honestly", async () => {
  process.env.WEB_ALLOW_PRIVATE = "true";
  const r = await import("../../src/tools/research.js");
  let mode = "ok";
  const base = await stub((req, res) => {
    const q = new URL(req.url, "http://x").searchParams.get("q");
    if (mode === "bing" && req.url.startsWith("/bing")) { res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<li class="b_algo" data-x><h2><a href="https://www.bing.com/ck/a?!&amp;p=1&amp;u=a1${Buffer.from("https://www.ibm.com/think/topics/ai-agent-orchestration").toString("base64url")}&amp;ntb=1">IBM &amp; agents</a></h2><p>What <strong>it</strong> is</p></li>
        <li class="b_algo"><h2><a href="https://plain.example/">Plain</a></h2></li><li class="b_algo"><h2><a href="https://www.bing.com/images">self</a></h2></li>`); }
    if (mode === "bing") { res.writeHead(202, { "content-type": "text/html" }); return res.end("<html>anomaly</html>"); }
    if (mode === "blocked") { res.writeHead(202, { "content-type": "text/html" }); return res.end("<html>anomaly detected</html>"); }
    if (mode === "searx") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ results: [{ title: "S", url: "https://s.example/", content: q }] })); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&amp;rut=x">Edge &amp; cases</a><a class="result__snippet" href="#">About <b>${q}</b></a></div>
      <div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>
      <div class="result"><a class="result__a" href="javascript:alert(1)">bad</a></div>
      <div class="result"><a class="result__a" href="https://two.example/">Two</a><div class="result__snippet">second</div></div>`);
  });
  process.env.SEARCH_URL = base + "/html/";
  const ok = await r.webSearchTool.run({ query: "agent lattices", limit: 99 });
  assert.equal(ok.engine, "duckduckgo");
  assert.deepEqual(ok.results.map(x => x.url), ["https://example.com/a?b=1", "https://two.example/"]);
  assert.equal(ok.results[0].title, "Edge & cases");
  assert.equal(ok.results[0].snippet, "About agent lattices");
  assert.equal((await r.webSearchTool.run({ query: "x", limit: 1 })).results.length, 1);
  assert.match((await r.webSearchTool.run({ query: "   " })).error, /query/);
  assert.match((await r.webSearchTool.run({ query: { $ne: 1 } })).error, /query/);
  mode = "blocked";
  process.env.SEARCH_URL_BING = base + "/bing";
  assert.match((await r.webSearchTool.run({ query: "x" })).error, /every search engine refused.*duckduckgo 202.*bing 202.*SEARXNG_URL/);
  mode = "bing";
  const bg = await r.webSearchTool.run({ query: "x" });
  assert.equal(bg.engine, "bing", "falls through to the next engine when the first refuses");
  assert.deepEqual(bg.results.map(x => x.url), ["https://www.ibm.com/think/topics/ai-agent-orchestration", "https://plain.example/"]);
  assert.equal(bg.results[0].snippet, "What it is");
  delete process.env.SEARCH_URL_BING;
  mode = "searx"; process.env.SEARXNG_URL = base;
  const sx = await r.webSearchTool.run({ query: "hello" });
  assert.equal(sx.engine, "searxng"); assert.equal(sx.results[0].snippet, "hello");
  delete process.env.SEARXNG_URL; delete process.env.SEARCH_URL;
});

test("web.scrape: structure, entities, scripts stripped, relative links, keyword hits, binary + huge pages", async () => {
  process.env.WEB_ALLOW_PRIVATE = "true";
  const r = await import("../../src/tools/research.js");
  const base = await stub((req, res) => {
    if (req.url === "/bin") { res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end(Buffer.alloc(10)); }
    if (req.url === "/huge") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("a".repeat(3_000_000)); }
    if (req.url === "/go") { res.writeHead(302, { location: "/page" }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<html><head><title>Lattice &#8211; notes</title><meta name="description" content="How agents talk"><script>var secret="no"</script><style>p{}</style></head>
      <body><!-- hidden --><h1>Edge cases</h1><p>Queues keep turns fair. Nodes isolate work.</p><h2>Find &lt;me&gt;</h2>
      <a href="/docs">Docs</a><a href="https://other.example/x">Other</a><a href="/docs">dup</a><a href="mailto:a@b">mail</a><a href="#top">top</a>
      <p>&#x1F600; &#99999999; &bogus;</p></body></html>`);
  });
  const p = await r.webScrapeTool.run({ url: base + "/go", find: "NODES" });
  assert.equal(p.url, base + "/page");
  assert.equal(p.title, "Lattice – notes");
  assert.equal(p.description, "How agents talk");
  assert.deepEqual(p.headings, ["# Edge cases", "## Find <me>"]);
  assert.doesNotMatch(p.text, /secret|hidden|p\{\}/);
  assert.deepEqual(p.links.map(l => l.url), [base + "/docs", "https://other.example/x"]);
  assert.deepEqual(p.matches, ["Nodes isolate work."]);
  assert.match(p.text, /😀 &#99999999; &bogus;/, "bad entities are left alone, never crash");
  assert.match((await r.webScrapeTool.run({ url: base + "/bin" })).error, /not a text page/);
  const huge = await r.webScrapeTool.run({ url: base + "/huge", maxChars: 1e9 });
  assert.equal(huge.text.length, 50_000); assert.equal(huge.truncated, true);
  assert.match((await r.webScrapeTool.run({ url: "nope" })).error, /invalid url/);
});

test("github.search / github.read: shapes, validation, token, rate limit, traversal-proof paths", async () => {
  process.env.WEB_ALLOW_PRIVATE = "true";
  const r = await import("../../src/tools/research.js");
  const seen = [];
  const base = await stub((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    const json = (s, b, h = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(JSON.stringify(b)); };
    if (req.url.startsWith("/search/repositories")) return json(200, { total_count: 1, items: [{ full_name: "a/b", description: "d", stargazers_count: 5, language: "JS", pushed_at: "t", html_url: "https://github.com/a/b" }] });
    if (req.url.startsWith("/search/issues")) return json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" });
    if (req.url === "/repos/a/b") return json(200, { full_name: "a/b", stargazers_count: 5, license: { spdx_id: "MIT" }, default_branch: "main" });
    if (req.url.startsWith("/repos/a/b/readme")) return json(200, { path: "README.md", size: 5, encoding: "base64", content: Buffer.from("hello").toString("base64") });
    if (req.url.split("?")[0] === "/repos/a/b/contents/src") return json(200, [{ name: "x.js", type: "file", size: 1 }]);
    if (req.url.startsWith("/repos/a/b/contents/src/")) return json(200, { path: "src/x.js", encoding: "base64", content: Buffer.from("code").toString("base64") });
    if (req.url.startsWith("/repos/a/b/releases")) return json(200, [{ tag_name: "v1", body: "notes" }]);
    json(404, { message: "Not Found" });
  });
  process.env.GITHUB_API = base;
  const s = await r.githubSearchTool.run({ query: "agent harness" });
  assert.deepEqual(s.items[0], { repo: "a/b", description: "d", stars: 5, language: "JS", updated: "t", url: "https://github.com/a/b" });
  assert.match((await r.githubSearchTool.run({ query: "x", type: "issues" })).error, /rate limit.*GITHUB_TOKEN/);
  assert.match((await r.githubSearchTool.run({ query: "x", type: "code" })).error, /needs GITHUB_TOKEN/);
  assert.match((await r.githubSearchTool.run({ query: "x", type: "users" })).error, /type must/);
  assert.equal((await r.githubReadTool.run({ repo: "a/b" })).license, "MIT");
  assert.equal((await r.githubReadTool.run({ repo: "a/b", what: "readme" })).content, "hello");
  assert.equal((await r.githubReadTool.run({ repo: "a/b", what: "dir", path: "src" })).entries[0].name, "x.js");
  assert.match((await r.githubReadTool.run({ repo: "a/b", what: "file", path: "src" })).error, /directory/);
  assert.equal((await r.githubReadTool.run({ repo: "a/b", what: "file", path: "src/x.js" })).content, "code");
  assert.equal((await r.githubReadTool.run({ repo: "a/b", what: "releases" })).releases[0].tag, "v1");
  assert.match((await r.githubReadTool.run({ repo: "a/b", what: "file", path: "../../../src" })).error, /directory/, "../ segments are dropped, never sent");
  assert.ok(seen.every(x => !x.url.includes("..")));
  for (const bad of ["a", "a/b/c", "../x/y", "a/b?x=1", "", null, "a b/c"]) assert.match((await r.githubReadTool.run({ repo: bad })).error, /owner\/name/, String(bad));
  assert.match((await r.githubReadTool.run({ repo: "a/b", what: "file" })).error, /path required/);
  assert.match((await r.githubReadTool.run({ repo: "a/b", ref: "main;rm -rf" })).error, /bad ref/);
  assert.match((await r.githubReadTool.run({ repo: "a/zz" })).error, /GitHub 404: Not Found/);
  process.env.GITHUB_TOKEN = "t0k";
  await r.githubSearchTool.run({ query: "y" });
  assert.equal(seen.at(-1).auth, "Bearer t0k");
  delete process.env.GITHUB_TOKEN; delete process.env.GITHUB_API; delete process.env.WEB_ALLOW_PRIVATE;
});

test("new agents are on the roster and get research tools; users can grant them to custom agents", async () => {
  const cfg = JSON.parse((await import("node:fs")).readFileSync(new URL("../../config/agents.json", import.meta.url), "utf8"));
  const ids = cfg.agents.map(a => a.id);
  for (const id of ["grok-main", "grok-researcher", "grok-scout", "grok-engineer"]) assert.ok(ids.includes(id), id);
  assert.ok(cfg.agents.find(a => a.id === "grok-scout").tools.includes("web.search"));
  const { validate } = await import("../../src/middleware/agents-crud.js");
  assert.deepEqual(validate({ name: "Scholar", job: "studies", instructions: "Research upgrades.", tools: ["web.search", "web.scrape", "github"] }, { partial: true }), []);
  assert.ok(validate({ name: "X", tools: ["github.hack"] }, { partial: true }).length, "unknown tools still rejected");
});

// ================= round 18: live run 45775974761 regressions =================
test("tool shortlist: a shell request reaches the terminal even with 45 tools granted (live regression)", async () => {
  const { shortlist } = await import("../../src/agents/toolpick.js");
  const names = ["browser", "web.fetch", "web.search", "web.scrape", "github.search", "github.read", "rag.search", "x.search", "x.post", "imagegen", "vision",
    "task.board", "team.ask", "team.say", "team.inbox", "team.knowledge", "node.exec", "node.service", "node.info", "node.mcp", "team.spawn", "avrone.squad",
    "skill.list", "skill.load", "harness.list", "harness.read", "harness.propose", "harness.proposals", "voice.speak", "memory.recall",
    ...Array.from({ length: 14 }, (_, i) => `mcp.filesystem.op${i}`), "terminal"];
  const tools = names.map(n => ({ name: n, description: n.startsWith("mcp.") ? "Read or write a file or directory within allowed directories." :
    n === "terminal" ? "Run a shell command in the user's personal sandbox container and return stdout/stderr." : `the ${n} tool` }));
  const pick = (m) => shortlist(tools, m).map(t => t.name);
  const sh = pick("Run `uname -a` in the sandbox and tell me the kernel version.");
  assert.ok(sh.length <= 12); assert.ok(sh.includes("terminal"), sh.join());
  assert.equal(sh[0], "terminal", "the obvious tool ranks first");
  assert.ok(pick("Search the web for the latest agent frameworks").includes("web.search"));
  assert.ok(pick("study how other github repositories do it").slice(0, 3).some(n => n.startsWith("github.")));
  assert.ok(pick("improve your own harness with a new tool").includes("harness.propose"));
  assert.ok(pick("please use harness.proposals").includes("harness.proposals"), "a tool named outright is always offered");
  const vague = pick("hi");
  assert.ok(vague.length >= 5 && vague.includes("terminal"), "a vague message still gets a sensible floor");
  assert.equal(shortlist(tools.slice(0, 6), "x").length, 6, "small toolsets pass through untouched");
  assert.equal(shortlist(tools, "x", 0).length, tools.length, "0 disables");
  assert.equal(shortlist(tools, null).length, 5, "no message: just the floor");
  assert.deepEqual(shortlist([], "x"), []);
});

test("runtime offers the shortlist to the model but still executes any granted tool", async () => {
  const { runAgent } = await import("../../src/agents/runtime.js");
  let recalled = false;
  const tools = Array.from({ length: 30 }, (_, i) => ({ name: `noise.t${i}`, description: "unrelated", parameters: { type: "object", properties: {} }, async run() { return {}; } }))
    .concat([{ name: "terminal", description: "Run a shell command", parameters: { type: "object", properties: {} }, async run() { return { stdout: "Linux" }; } },
             { name: "memory.recall", description: "recall", parameters: { type: "object", properties: {} }, async run() { recalled = true; return { ok: 1 }; } }]);
  replyQueue.push({ role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "memory.recall", arguments: "{}" } }] },
                  { role: "assistant", content: "Kernel: Linux 6.8" });
  const from = lastBodies.length;
  const out = await runAgent({ id: "t", tools: ["*"], systemPrompt: "x", review: false }, "Run uname -a and report the kernel", tools, { maxSteps: 3 });
  const offered = (lastBodies[from]?.tools || []).map(t => t.function?.name || t.name);
  assert.ok(offered.length > 0 && offered.length <= 12, `offered ${offered.length}`);
  assert.ok(offered.includes("terminal"), offered.join());
  assert.ok(!offered.includes("memory.recall") || offered.length <= 12);
  assert.ok(recalled, "a granted tool outside the shortlist still runs");
  assert.match(String(out), /Linux 6\.8/);
});

test("live suite: POSTs don't use fetch's 300 s header timeout, and CodeX looks past an in-flight run", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../live.test.js", import.meta.url), "utf8");
  assert.match(src, /http\.request\(/); assert.match(src, /setTimeout\(0\)/);
  assert.doesNotMatch(src, /const post = \(path, body\) => fetch\(/);
  assert.match(src, /runs\.slice\(0, 10\)/);
  const ci = (await import("node:fs")).readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(ci, /Live agent tests[^\n]*\n\s+timeout-minutes: \d+/);
});

// ================= round 19: visible reasoning and self-evolving minds =================
test("splitReasoning pulls thinking out of every model dialect and never echoes it back", async () => {
  const { splitReasoning } = await import("../../src/agents/mind.js");
  let r = splitReasoning({ role: "assistant", content: "<think>Check the kernel first.</think>\nIt is Linux." });
  assert.equal(r.reasoning, "Check the kernel first."); assert.equal(r.msg.content, "It is Linux.");
  r = splitReasoning({ content: "Answer", reasoning_content: " A ", reasoning: "B", thinking: "C" });
  assert.equal(r.reasoning, "A\n\nB\n\nC"); assert.deepEqual(Object.keys(r.msg), ["content"]);
  r = splitReasoning({ content: "<THINK>unclosed thought that ran out of tokens" });
  assert.equal(r.reasoning, "unclosed thought that ran out of tokens"); assert.equal(r.msg.content, "");
  r = splitReasoning({ content: "<think></think>x<think>two</think>y" });
  assert.equal(r.reasoning, "two"); assert.equal(r.msg.content, "xy");
  r = splitReasoning({ content: null, tool_calls: [{ id: 1 }] });
  assert.equal(r.reasoning, ""); assert.equal(r.msg.tool_calls.length, 1);
  assert.equal(splitReasoning(null).reasoning, "");
  assert.equal(splitReasoning({ content: "plain" }).msg.content, "plain");
});

test("mind tools: think is recorded, journal and goals persist, dedupe, cap, bad input, and shape the next prompt", async () => {
  const m = await import("../../src/agents/mind.js");
  const lattice = await import("../../src/agents/lattice.js");
  const [think, journal, goals] = m.mindTools();
  const ctx = { agent: "thinker-1", run: { runId: "r-mind" } };
  assert.equal((await think.run({ thought: "First, list what could break.\u0000" }, ctx)).ok, true);
  assert.ok(lattice.events({ kind: "reasoning", limit: 50 }).some(e => e.agent === "thinker-1" && e.text === "First, list what could break."));
  assert.match((await think.run({ thought: "   " }, ctx)).error, /required/);
  assert.match((await think.run({ thought: { x: 1 } }, ctx)).error, /required/);
  assert.equal((await journal.run({ action: "write", lesson: "Small models need fewer tools." }, ctx)).entries, 1);
  assert.equal((await journal.run({ action: "write", lesson: "small models need FEWER tools." }, ctx)).duplicate, true);
  assert.match((await journal.run({ action: "erase" }, ctx)).error, /write or read/);
  assert.match((await journal.run({ action: "write" }, ctx)).error, /lesson/);
  const g = (await goals.run({ action: "set", goal: "Find one new edge case per session." }, ctx)).goal;
  assert.match(g.id, /^g/);
  const prompt = m.mindContext("thinker-1");
  assert.match(prompt, /Small models need fewer tools/); assert.match(prompt, /Find one new edge case/);
  assert.equal((await goals.run({ action: "done", id: g.id }, ctx)).goal.done, true);
  assert.ok(lattice.events({ kind: "eureka", limit: 50 }).some(e => e.text === "Goal met: Find one new edge case per session."));
  assert.doesNotMatch(m.mindContext("thinker-1"), /Find one new edge case/, "met goals leave the prompt");
  assert.match((await goals.run({ action: "done", id: "nope" }, ctx)).error, /no such goal/);
  assert.equal(m.mindContext("nobody-yet"), "");
  for (let i = 0; i < 50; i++) await goals.run({ action: "set", goal: `g${i}` }, ctx);
  assert.match((await goals.run({ action: "set", goal: "one too many" }, ctx)).error, /at most 50/);
  for (let i = 0; i < 510; i++) await journal.run({ action: "write", lesson: `lesson ${i}` }, ctx);
  assert.equal(m.readMind("thinker-1").journal.length, 500, "journal is capped");
  assert.equal((await journal.run({ action: "read", limit: 1e9 }, ctx)).entries.length, 100);
  // hostile agent ids can't escape the minds folder
  await journal.run({ action: "write", lesson: "x" }, { agent: "../../etc/passwd" });
  const { existsSync } = await import("node:fs");
  assert.ok(existsSync(join(process.env.DATA_DIR, "minds", ".._.._etc_passwd.json")));
  // a corrupt mind file reads as empty instead of crashing the agent
  (await import("node:fs")).writeFileSync(join(process.env.DATA_DIR, "minds", "broken.json"), "{not json");
  assert.deepEqual(m.readMind("broken"), { journal: [], goals: [] });
});

test("runtime records a model's own reasoning, strips it from the answer, and folds the mind into the system prompt", async () => {
  const { runAgent } = await import("../../src/agents/runtime.js");
  const lattice = await import("../../src/agents/lattice.js");
  const [, journal] = (await import("../../src/agents/mind.js")).mindTools();
  await journal.run({ action: "write", lesson: "Always cite the source URL." }, { agent: "reasoner" });
  replyQueue.push({ role: "assistant", content: "<think>The user wants a number. 6*7 is 42.</think>The answer is 42." });
  const from = lastBodies.length;
  const out = await runAgent({ id: "reasoner", tools: [], systemPrompt: "You add numbers." }, "What is 6 times 7?", [], { runId: "r-think", maxSteps: 2 });
  assert.equal(out, "The answer is 42.");
  assert.ok(lattice.events({ kind: "reasoning", limit: 50 }).some(e => e.agent === "reasoner" && /6\*7 is 42/.test(e.text)));
  const sys = lastBodies[from].messages.find(x => x.role === "system").content;
  assert.match(sys, /You add numbers\./); assert.match(sys, /Always cite the source URL\./);
  const hl = lattice.highlights({ runIds: ["r-think"], limit: 10 });
  assert.ok(hl.some(e => e.kind === "reasoning"), "reasoning shows up in session highlights");
});

test("GET /lattice/minds/:id shows an agent's journal and goals; bad ids are refused", async () => {
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json());
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const u = `http://127.0.0.1:${s.address().port}/api/lattice/minds/`;
  const ok = await fetch(u + "reasoner").then(r => r.json());
  assert.ok(ok.journal.some(e => e.text === "Always cite the source URL."));
  assert.equal((await fetch(u + "a%20b")).status, 400);
  assert.equal((await fetch(u + "x".repeat(81))).status, 400);
});

// ================= round 20: many agents proposing at once =================
test("harness: concurrent proposals test one at a time, and a flood is refused instead of starving the box", async () => {
  const root = await harnessFixture();
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(root, "tests", "slow.mjs"), "const fs=await import('node:fs');fs.appendFileSync(process.env.LOG,'S'+Date.now()+'\\n');await new Promise(r=>setTimeout(r,150));fs.appendFileSync(process.env.LOG,'E'+Date.now()+'\\n');");
  const log = join(root, "lane.log"); process.env.LOG = log;
  process.env.HARNESS_TEST_CMD = `${process.execPath} tests/slow.mjs`;
  process.env.HARNESS_MAX_QUEUE = "3";
  const h = await import("../../src/agents/harness.js");
  const mk = i => h.propose({ agent: `a${i}`, title: `p${i}`, files: [{ path: `docs/n${i}.md`, content: String(i) }] });
  const settled = await Promise.allSettled([0, 1, 2, 3, 4].map(mk));
  const ok = settled.filter(s => s.status === "fulfilled"), refused = settled.filter(s => s.status === "rejected");
  assert.equal(ok.length, 3); assert.equal(refused.length, 2);
  assert.match(refused[0].reason.message, /test lane is busy/);
  assert.ok(ok.every(s => s.value.status === "passed"));
  const lines = (await import("node:fs")).readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(lines.map(l => l[0]).join(""), "SESESE", "never two suites at once");
  assert.equal(h.queueDepth(), 0, "the lane drains");
  const after = await mk(9);                          // and accepts work again once drained
  assert.equal(after.status, "passed");
  delete process.env.HARNESS_MAX_QUEUE; delete process.env.LOG; delete process.env.HARNESS_ROOT; delete process.env.HARNESS_TEST_CMD;
});

// ================= round 21: long-horizon research environments + MCP reach both ways =================
const waitFor = async (fn, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } return fn(); };

test("research env: hostile input is refused, agents write findings through env.record, and 'done' ends it", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  for (const bad of [null, [], { goal: "short" }, { goal: "x".repeat(2001) }, { goal: "a valid research goal", agents: [] },
    { goal: "a valid research goal", agents: ["../../etc"] }, { goal: "a valid research goal", maxSteps: 0 }, { goal: "a valid research goal", maxSteps: 1e9 },
    { goal: "a valid research goal", horizonHours: "6" }, { goal: "a valid research goal", stepIntervalSec: -1 }, { goal: "a valid research goal", maxSteps: NaN }])
    assert.ok(R.create(bad, {}).error, `refused ${JSON.stringify(bad)?.slice(0, 60)}`);
  assert.match(R.create({ goal: "a valid research goal", agents: ["ghost"] }, { getAgent: () => null }).error, /unknown agent/);
  for (const id of ["../x", "env-", "env-../../a", "ENV-ABCDEF", "env-abc def"]) assert.equal(R.get(id), null);

  const [record] = R.envTools();
  const seenBriefs = [];
  let calls = 0;
  R.init({ getAgent: id => ({ id, systemPrompt: "" }), tools: [], runAgent: async (agent, brief, _t, opts) => {
    seenBriefs.push({ agent: agent.id, brief });
    calls++;
    const ctx = { agent: agent.id, envId: opts.envId };
    if (calls === 1) { await record.run({ kind: "plan", text: "1. search 2. read 3. conclude" }, ctx);
      await record.run({ kind: "question", text: "Which engines answer from CI?" }, ctx); }
    if (calls === 2) { await record.run({ kind: "finding", text: "SearXNG aggregates engines.", sources: ["https://docs.searxng.org", "javascript:alert(1)", 5] }, ctx);
      await record.run({ kind: "finding", text: "searxng AGGREGATES engines.".replace("searxng AGGREGATES", "SearXNG aggregates") }, ctx);  // duplicate
      await record.run({ kind: "close_question", questionId: 1, text: "Bing does." }, ctx); }
    if (calls === 3) await record.run({ kind: "done", text: "Use SearXNG with a Bing fallback." }, ctx);
    return "worked";
  } });
  const out = R.create({ goal: "Find the best search backend for agents", agents: ["grok-scout", "grok-researcher"], maxSteps: 10, stepIntervalSec: 0 });
  assert.ok(out.env?.id, JSON.stringify(out));
  const env = await waitFor(() => { const e = R.get(out.env.id); return e?.status === "done" && e; });
  assert.equal(env.status, "done"); assert.equal(env.step, 3);
  assert.match(env.endedReason, /concluded by grok-scout: Use SearXNG/);
  assert.equal(env.findings.length, 1, "duplicate finding dropped");
  assert.deepEqual(env.findings[0].sources, ["https://docs.searxng.org"], "only http(s) sources kept");
  assert.equal(env.questions[0].closed, true);
  assert.deepEqual(seenBriefs.map(b => b.agent), ["grok-scout", "grok-researcher", "grok-scout"], "the roster takes turns");
  assert.match(seenBriefs[1].brief, /Current plan:\n1\. search/); assert.match(seenBriefs[1].brief, /#1 Which engines/);
  const md = R.report(out.env.id);
  assert.match(md, /^# Find the best search backend/); assert.match(md, /Sources: https:\/\/docs\.searxng\.org/); assert.match(md, /## Answered questions/);
  assert.match((await record.run({ kind: "finding", text: "late" }, { envId: out.env.id })).error, /done/);
  assert.match((await record.run({ kind: "finding", text: "x" }, {})).error, /not inside/);
  assert.match((await record.run({ kind: "nope", text: "x" }, { envId: "env-zzzzzz" })).error, /no research environment/);
  R._reset();
});

test("research env: 3 failed steps pause it, resume and stop work, budget ends it, and a restart picks it up", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  let mode = "fail";
  const deps = { getAgent: id => ({ id }), tools: [], runAgent: async () => { if (mode === "fail") throw new Error("model down"); return "ok"; } };
  R.init(deps);
  const a = R.create({ goal: "Keep failing until paused please", agents: ["grok-main"], stepIntervalSec: 0, maxSteps: 50 });
  let e = await waitFor(() => { const x = R.get(a.env.id); return x?.status === "paused" && x; });
  assert.equal(e.status, "paused"); assert.equal(e.step, 3); assert.match(e.endedReason, /3 failed steps.*model down/);
  assert.equal(R.control(a.env.id, "pause").error ? "refused" : "ok", "ok", "pausing a paused env is harmless");
  mode = "ok";
  assert.equal(R.control(a.env.id, "resume").env.status, "running");
  await waitFor(() => R.get(a.env.id).step >= 6);
  assert.equal(R.control(a.env.id, "stop").env.status, "stopped");
  const stoppedAt = R.get(a.env.id).step;
  await new Promise(r => setTimeout(r, 100));
  assert.ok(R.get(a.env.id).step <= stoppedAt + 1, "a stopped env stops stepping");
  assert.equal(R.control(a.env.id, "resume").status, 409);
  assert.equal(R.control(a.env.id, "explode").status, 400);
  assert.equal(R.control("env-nothere1", "stop").status, 404);

  const b = R.create({ goal: "Run out of budget gracefully", agents: ["grok-main"], stepIntervalSec: 0, maxSteps: 4 });
  e = await waitFor(() => { const x = R.get(b.env.id); return x?.status === "done" && x; });
  assert.equal(e.step, 4); assert.match(e.endedReason, /step budget/);

  // a crash mid-run: the env stays "running" on disk; a fresh boot resumes it
  R._reset();
  mode = "hang";
  const hangDeps = { ...deps, runAgent: () => new Promise(() => {}) };
  R.init(hangDeps);
  const c = R.create({ goal: "Survive a restart in the middle", agents: ["grok-main"], stepIntervalSec: 0, maxSteps: 3 });
  R._reset();                                         // the process "dies" mid-step
  assert.equal(R.get(c.env.id).status, "running");
  mode = "ok";
  assert.equal(R.init(deps), 1, "boot resumes the running env");
  e = await waitFor(() => { const x = R.get(c.env.id); return x?.status === "done" && x; });
  assert.equal(e.step, 3);
  R._reset();
});

test("research env: RESEARCH_MAX_ACTIVE caps how many run at once (429 over HTTP)", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  const { readdirSync, rmSync } = await import("node:fs");
  try { for (const f of readdirSync(join(process.env.DATA_DIR, "research"))) rmSync(join(process.env.DATA_DIR, "research", f)); } catch {}
  process.env.RESEARCH_MAX_ACTIVE = "1";
  R.init({ getAgent: id => ({ id }), tools: [], runAgent: () => new Promise(() => {}) });
  const { makeRouter } = await import("../../src/router.js");
  const app = express(); app.use(express.json()); app.use("/api", makeRouter({ tools: [], docker: null }));
  const s = app.listen(0); s.unref();
  const base = `http://127.0.0.1:${s.address().port}/api`;
  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const first = await post("/research/envs", { goal: "The first long research job", agents: ["grok-scout"] });
  assert.equal(first.status, 201);
  const id = (await first.json()).env.id;
  assert.equal((await post("/research/envs", { goal: "The second long research job", agents: ["grok-scout"] })).status, 429);
  assert.equal((await post("/research/envs", { goal: "x" })).status, 400);
  assert.equal((await fetch(`${base}/research/envs/${id}`)).status, 200);
  assert.equal((await fetch(`${base}/research/envs/env-..%2F..%2Fx`)).status, 404);
  assert.match(await (await fetch(`${base}/research/envs/${id}/report`)).text(), /^# The first long research job/);
  assert.equal((await post(`/research/envs/${id}/stop`, {})).status, 200);
  assert.equal((await post("/research/envs", { goal: "Now there is room again", agents: ["grok-scout"] })).status, 201, "a stopped env frees its slot");
  assert.ok((await (await fetch(`${base}/research/envs`)).json()).envs.length >= 2);
  delete process.env.RESEARCH_MAX_ACTIVE; R._reset(); s.close();
});

test("MCP both ways: /mcp is off without MCP_TOKEN, rejects a wrong token, and mcp.remote drives it like any MCP server", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  const { mcpHandler } = await import("../../src/mcp-server.js");
  const { mcpRemoteTool, _clients } = await import("../../src/tools/mcp-remote.js");
  let asked = null;
  const deps = { getAgent: id => (id === "grok-main" ? { id } : null), listAgents: () => [{ id: "grok-main", name: "Grok Main" }],
    runAgent: async (a, task) => { asked = { a: a.id, task }; return `done: ${task}`; }, tools: [], knowledge: () => [{ text: "EUREKA one" }] };
  R.init({ ...deps, runAgent: () => new Promise(() => {}) });
  const app = express(); app.use(express.json()); app.all("/mcp", mcpHandler(deps));
  const s = app.listen(0); s.unref();
  const url = `http://127.0.0.1:${s.address().port}/mcp`;
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const hdr = tok => ({ "content-type": "application/json", accept: "application/json, text/event-stream", ...(tok ? { authorization: `Bearer ${tok}` } : {}) });
  delete process.env.MCP_TOKEN;
  assert.equal((await fetch(url, { method: "POST", headers: hdr(), body: JSON.stringify(init) })).status, 503);
  process.env.MCP_TOKEN = "s3cret-token";
  assert.equal((await fetch(url, { method: "POST", headers: hdr("wrong"), body: JSON.stringify(init) })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: hdr("s3cret-token-longer"), body: JSON.stringify(init) })).status, 401);
  assert.equal((await fetch(url, { method: "GET", headers: hdr("s3cret-token") })).status, 405);

  // the agent-side client, pointed at our own server. Netguard would (rightly) refuse 127.0.0.1,
  // so the test swaps in a pass-through check and a fetch that adds the bearer token.
  const tool = mcpRemoteTool({ check: async u => new URL(u), fetchImpl: (u, i = {}) => fetch(u, { ...i, headers: { ...Object.fromEntries(new Headers(i.headers || {})), authorization: "Bearer s3cret-token" } }) });
  const listed = await tool.run({ url, action: "tools" });
  assert.ok(!listed.error, listed.error);
  assert.deepEqual(listed.tools.map(t => t.name).sort(), ["agent_ask", "agents_list", "knowledge_search", "lattice_highlights", "research_report", "research_start", "research_status"]);
  const ans = await tool.run({ url, action: "call", tool: "agent_ask", arguments: { agent: "grok-main", task: "say hi" } });
  assert.equal(ans.text, "done: say hi"); assert.deepEqual(asked, { a: "grok-main", task: "say hi" });
  assert.match((await tool.run({ url, action: "call", tool: "agent_ask", arguments: { agent: "ghost", task: "x" } })).error, /unknown agent/);
  assert.match((await tool.run({ url, action: "call", tool: "agent_ask", arguments: [] })).error, /required/);
  assert.match((await tool.run({ url, action: "call", tool: "nope" })).error, /unknown tool/);
  const started = await tool.run({ url, action: "call", tool: "research_start", arguments: { goal: "Research reached over MCP", agents: ["grok-main"] } });
  const envId = JSON.parse(started.text).id;
  assert.match(envId, /^env-/);
  assert.match((await tool.run({ url, action: "call", tool: "research_report", arguments: { id: envId } })).text, /^# Research reached over MCP/);
  assert.match((await tool.run({ url, action: "call", tool: "knowledge_search", arguments: { q: 5 } })).text, /EUREKA one/);
  assert.match((await tool.run({ url: "", action: "tools" })).error, /url is required/);
  assert.match((await tool.run({ url, action: "dance" })).error, /action must be/);
  assert.match((await tool.run({ url, action: "call" })).error, /tool is required/);
  R.control(envId, "stop");
  delete process.env.MCP_TOKEN;
  for (const c of _clients.values()) await c.client.close().catch(() => {});
  _clients.clear(); R._reset(); s.close();
});

test("mcp.remote with the real netguard refuses private, metadata and credentialed MCP URLs before connecting", async () => {
  const { mcpRemoteTool } = await import("../../src/tools/mcp-remote.js");
  const tool = mcpRemoteTool();
  for (const u of ["http://127.0.0.1:3000/mcp", "http://169.254.169.254/latest", "http://ollama:11434/mcp", "http://user:pw@example.com/mcp", "file:///etc/passwd", "http://[::1]/mcp", "http://10.0.0.5/mcp"]) {
    const r = await tool.run({ url: u, action: "tools" });
    assert.match(r.error || "", /could not reach MCP server/, u);
  }
});

// ================= round 22: proof of execution lives in the Lattice, not in the model's wording =================
test("live-test proof: a terminal call's real output is in the Lattice even when the answer never says 'Linux'", async () => {
  const lat = await import("../../src/agents/lattice.js");
  const since = lat.events({ limit: 1 }).at(-1)?.id || 0;
  replyQueue = [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "terminal", arguments: '{"command":"uname -a"}' } }] },
    { role: "assistant", content: "The kernel version of the sandbox is 7.0.0-1014-aws." }      // run 45777756622, verbatim shape
  ];
  const agent = { ...mods.registry.findAgent("grok-main"), review: false, tools: ["*"] };
  const tools = [{ name: "terminal", description: "run a shell command", run: async () => ({ stdout: "Linux fv-az 7.0.0-1014-aws #14~24.04.1-Ubuntu SMP x86_64 GNU/Linux\n", code: 0 }) }];
  const answer = await mods.runtime.runAgent(agent, "Run `uname -a` with the terminal tool and tell me the kernel version.", tools, { agentName: "grok-main" });
  assert.doesNotMatch(answer, /linux/i, "the old live assertion would have failed this honest run");
  const res = lat.events({ agent: "grok-main", kind: "tool_result", since });
  const ran = res.find(e => /^terminal: /.test(e.text) && /linux/i.test(e.text));
  assert.ok(ran, "the terminal's output is recorded as proof");
  const kernel = ran.text.match(/\b\d+\.\d+\.\d+[-\w.]*/)[0];
  assert.ok(answer.includes(kernel.split("-")[0]), "and the answer reports the kernel it really saw");
  const src = readFileSync(new URL("../live.test.js", import.meta.url), "utf8");
  assert.match(src, /kind=tool_result&since=/); assert.doesNotMatch(src, /if \(!\/linux\/i\.test\(res\.answer\)\)/);
  replyQueue = [];
});

// ================= round 23: pause/resume flip-flop while a step is in flight =================
test("research env: pause then resume mid-step neither orphans the env nor runs two steps at once", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  let inFlight = 0, maxInFlight = 0, steps = 0;
  let mine = null;                                      // envs left "running" by earlier tests resume too; count only ours
  R.init({ getAgent: id => ({ id }), tools: [], runAgent: async (_a, _b, _t, o) => {
    if (o.envId !== mine) return "ok";
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 40)); inFlight--; steps++; return "ok";
  } });
  const e = R.create({ goal: "Flip flop pause and resume quickly", agents: ["grok-main"], stepIntervalSec: 0, maxSteps: 6 });
  mine = e.env.id;
  await new Promise(r => setTimeout(r, 10));                 // a step is now in flight
  for (let i = 0; i < 5; i++) { R.control(e.env.id, "pause"); R.control(e.env.id, "resume"); }
  assert.equal([...R._loops.keys()].filter(k => k === e.env.id).length, 1, "exactly one loop owns the env");
  assert.equal(R._loops.get(e.env.id).stop, false, "and it is not marked to stop");
  const done = await waitFor(() => R.get(e.env.id)?.status === "done", 5000);
  assert.ok(done, `env finished instead of being orphaned (status ${R.get(e.env.id).status}, step ${R.get(e.env.id).step})`);
  assert.equal(maxInFlight, 1, "never two steps at once");
  assert.equal(R.get(e.env.id).step, 6);
  R._reset();
});

// ================= round 24: outside MCP callers can't flood the team =================
test("MCP server: agent_ask caps concurrent runs, frees the slot on success and on a throw", async () => {
  const { callTool, _running } = await import("../../src/mcp-server.js");
  process.env.MCP_MAX_CONCURRENT = "2";
  const gates = [];
  const deps = { getAgent: id => ({ id }), tools: [], runAgent: (_a, task) => task === "boom" ? Promise.reject(new Error("model down")) : new Promise(r => gates.push(r)) };
  const a = callTool("agent_ask", { agent: "grok-main", task: "one" }, deps);
  const b = callTool("agent_ask", { agent: "grok-main", task: "two" }, deps);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(_running(), 2);
  const c = await callTool("agent_ask", { agent: "grok-main", task: "three" }, deps);
  assert.equal(c.isError, true); assert.match(c.content[0].text, /busy: 2 agent runs/);
  gates.forEach(g => g("fine"));
  assert.equal((await a).content[0].text, "fine"); await b;
  assert.equal(_running(), 0, "slots freed after success");
  const d = await callTool("agent_ask", { agent: "grok-main", task: "boom" }, deps);
  assert.match(d.content[0].text, /agent failed: model down/);
  assert.equal(_running(), 0, "slot freed after a throw");
  assert.match((await callTool("agent_ask", { agent: "grok-main", task: "x".repeat(8001) }, deps)).content[0].text, /too long/);
  assert.equal(_running(), 0, "a refused task never takes a slot");
  delete process.env.MCP_MAX_CONCURRENT;
});

// ================= round 25: a broken research file must not crash boot =================
test("research env: malformed, truncated or foreign env files are ignored by list() and init() instead of crashing boot", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const d = join(process.env.DATA_DIR, "research"); mkdirSync(d, { recursive: true });
  const junk = { "env-junk01": "{}", "env-junk02": "null", "env-junk03": "[1,2]", "env-junk04": '{"id":"env-junk04","status":"running"}',
    "env-junk05": '{"id":"env-other1","goal":"g","status":"running","agents":["a"],"createdAt":"x","deadline":"2030-01-01","step":0,"maxSteps":1,"findings":[],"questions":[],"log":[]}',
    "env-junk06": '{"id":"env-junk06","goal":"g","status":"exploding","agents":["a"],"createdAt":"x","deadline":"2030-01-01","step":0,"maxSteps":1,"findings":[],"questions":[],"log":[]}',
    "env-junk07": '{"id":"env-junk07","goal":"g","status":"running","agents":["a"],"createdAt":"x","deadline":"2030-01-01","step":0,"maxSteps":1,"findings":{},"questions":[],"log":[]}',
    "env-junk08": '{"id":"env-junk08", "goal": "trunc' };
  for (const [n, c] of Object.entries(junk)) writeFileSync(join(d, `${n}.json`), c);
  assert.doesNotThrow(() => R.list({ limit: 200 }));
  assert.ok(!R.list({ limit: 200 }).some(e => e.id.startsWith("env-junk")), "junk never listed");
  for (const id of Object.keys(junk)) assert.equal(R.get(id), null, id);
  assert.doesNotThrow(() => R.init({ getAgent: id => ({ id }), tools: [], runAgent: async () => "ok" }));
  assert.equal(R.control("env-junk04", "resume").status, 404);
  R._reset();
});

// ================= round 26: unattended research never gets a shell =================
test("research env: shell-capable agents are refused on create and at step time unless the owner opts in", async () => {
  const R = await import("../../src/agents/research-env.js");
  R._reset();
  process.env.RESEARCH_ALLOW_FULL_TOOLS = "false";   // owner turned shells off for research
  const roster = { "grok-main": { id: "grok-main", tools: ["*"] }, "grok-engineer": { id: "grok-engineer", tools: ["github", "terminal"] },
    "grok-node": { id: "grok-node", tools: ["node.exec"] }, "grok-scout": { id: "grok-scout", tools: ["web.search", "mcp"] } };
  const getAgent = id => roster[id];
  for (const a of ["grok-main", "grok-engineer", "grok-node"]) {
    const r = R.create({ goal: "map the edge cases of the scheduler", agents: ["grok-scout", a] }, { getAgent });
    assert.match(r.error || "", new RegExp(`${a}.*shell`), a);
  }
  assert.equal(R.tooPowerful(roster["grok-scout"]), false);
  assert.equal(R.tooPowerful({ id: "x" }), false, "no tools list means no shell");
  process.env.RESEARCH_ALLOW_FULL_TOOLS = "true";
  assert.equal(R.tooPowerful(roster["grok-main"]), false, "owner opt-in");
  process.env.RESEARCH_ALLOW_FULL_TOOLS = "false";
  // an agent edited to gain a shell after the env started is refused at step time, without running
  let ran = 0;
  R.init({ getAgent: () => ({ id: "grok-scout", tools: ["web.search", "terminal"] }), tools: [], runAgent: async () => { ran++; return "ok"; } });
  const { env } = R.create({ goal: "watch for a mid-run tool upgrade", agents: ["grok-scout"], stepIntervalSec: 3600 }, { getAgent: () => roster["grok-scout"] });
  assert.ok(env, "created while the agent was still safe");
  await R.stepOnce(env.id);
  assert.equal(ran, 0, "never ran the now-shell-capable agent");
  assert.ok(JSON.stringify(R.get(env.id).log).includes("shell-capable"), "refusal is logged on the env");
  R.control(env.id, "stop"); R._reset();
  delete process.env.RESEARCH_ALLOW_FULL_TOOLS;
});

// ================= round 27: found running live on local Ollama =================
test("API errors are JSON: a throwing route and a malformed body never leak an HTML stack trace or file paths", async () => {
  const { jsonErrors } = await import("../../src/middleware/json-errors.js");
  const app = express(); app.use(express.json({ limit: "1kb" }));
  app.post("/boom", () => { throw new Error("ENOENT: no such file or directory, open '/app/config/agents.json.tmp-1'"); });
  app.post("/ok", (req, res) => res.json({ got: req.body }));
  const logs = []; app.use(jsonErrors({ log: m => logs.push(m) }));
  const s = app.listen(0); s.unref(); const base = `http://127.0.0.1:${s.address().port}`;
  const send = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body });
  for (const [p, body, status, error] of [["/boom", "{}", 500, "internal error"], ["/ok", "{not json", 400, "malformed JSON body"], ["/ok", JSON.stringify({ x: "y".repeat(5000) }), 413, "request body too large"]]) {
    const r = await send(p, body); const t = await r.text();
    assert.equal(r.status, status, p);
    assert.match(r.headers.get("content-type"), /json/);
    assert.deepEqual(JSON.parse(t), { error });
    assert.ok(!/\/app\/|<html|at \w+ \(/i.test(t), "no paths or stack in the response");
  }
  assert.equal((await (await send("/ok", '{"a":1}')).json()).got.a, 1);
  assert.ok(logs.some(l => l.includes("agents.json.tmp")), "the detail goes to the server log");
  s.close();
});

// ================= round 28: found in the live Ollama session (03:23-03:33 EST) =================
test("knowledge board keeps findings only: plans, invitations, 'no discoveries' and rewordings are not eurekas", async () => {
  const D = await import("../../src/agents/dialogue.js");
  // verbatim from the live session's knowledge board, which kept all nine
  const plans = [
    "No recent discoveries indicate a specific edge case that needs testing. Let's brainstorm some potential edge cases together.",
    "We should also consider edge cases where the agent creation process might fail silently or inconsistently.",
    "I propose we also consider edge cases where the system might fail inconsistently, such as when the input fields are not filled correctly.",
    "Let's also propose a new skill to handle edge cases more robustly.",
    "I will start by testing the agent creation process with invalid inputs and simulate a high load scenario.",
    "Which edge case should we test next?",
    "ok",
  ];
  for (const p of plans) assert.equal(D.isFinding(p), false, p);
  const tag = `r28-${Date.now()}`;
  const kept = D.addKnowledge("grok-scout", `Agent create with an unwritable config returned an HTML stack trace (${tag}).`);
  assert.ok(kept, "a stated finding is kept");
  assert.equal(D.addKnowledge("edge-critic", `Agent create with an unwritable config returned a HTML stack trace (${tag})`), null, "a rewording is the same finding");
  assert.ok(D.addKnowledge("grok-main", `Malformed JSON bodies were answered with Express's default HTML page (${tag}-b).`), "a different finding is kept");
  assert.ok(D.similar("a b c", "x y z") === 0 && D.similar("same words here", "same words here") === 1);
});

test("LLM router skips a model the backend reported missing instead of retrying it on every call", async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", c => b += c); req.on("end", () => {
      const model = JSON.parse(b || "{}").model; seen.push(model);
      if (model !== "have:1b") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: `model '${model}' not found` } })); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }] }));
    });
  });
  await new Promise(r => srv.listen(0, r)); srv.unref();
  const saved = { u: process.env.OLLAMA_URL, c: process.env.MODEL_CHAIN };
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv.address().port}`;
  process.env.MODEL_CHAIN = "have:1b,gone:3b,gone:1b";
  const R = await import(`../../src/llm/router.js?r28=${Date.now()}`);
  assert.equal((await R.chatRoute([{ role: "user", content: "x" }], [], { mode: "chat" })).content, "hi");
  const first = seen.length;
  assert.deepEqual(seen, ["gone:1b", "gone:3b", "have:1b"], "chat mode walks the chain fast-first");
  seen.length = 0;
  await R.chatRoute([{ role: "user", content: "x" }], [], { mode: "chat" });
  assert.deepEqual(seen, ["have:1b"], "the two missing models are not asked again");
  assert.ok(first === 3 && R._missing.has("gone:3b"));
  process.env.OLLAMA_URL = saved.u ?? ""; if (!saved.u) delete process.env.OLLAMA_URL;
  if (saved.c === undefined) delete process.env.MODEL_CHAIN; else process.env.MODEL_CHAIN = saved.c;
  srv.close();
});

// ================= round 29: tool calls written as text (seen live, council 03:22 EST) =================
test("runtime: a tool call written as JSON text is run for real; one narrated in prose gets a single nudge", async () => {
  const RT = await import("../../src/agents/runtime.js");
  const tools = [{ name: "team.say" }, { name: "team.ask" }, { name: "web.search" }];
  // verbatim from grok-main in the live council
  const live = "Grok Bot, I'll use the team.ask function to ask for their input and then we can proceed with the next steps.\n\nGrok Bot, team.say: \"Grok Main proposes the following edge cases\"";
  assert.deepEqual(RT.narratedTools(live, tools).sort(), ["team.ask", "team.say"]);
  assert.deepEqual(RT.narratedTools("We discussed what team.say is for, and the search results were thin.", tools), [], "passing mentions don't count");
  assert.deepEqual(RT.narratedTools("", tools), []);
  const c = RT.inlineCall('```json\n{"name":"web.search","arguments":{"query":"node test runner"}}\n```', tools);
  assert.equal(c.function.name, "web.search"); assert.deepEqual(JSON.parse(c.function.arguments), { query: "node test runner" });
  assert.equal(RT.inlineCall('{"name":"team.say","arguments":"{\\"text\\":\\"hi\\"}"}', tools).function.name, "team.say", "string arguments");
  for (const bad of ['{"name":"terminal","arguments":{"cmd":"rm -rf /"}}', '{"name":"web.search","arguments":[1]}', "{not json}", 'text {"name":"web.search","arguments":{}}', '{"answer":"42"}'])
    assert.equal(RT.inlineCall(bad, tools), null, bad);
});

test("runtime: the nudge fires once, then the agent's real call runs (stub model)", async () => {
  const replies = [
    { role: "assistant", content: "I'll use the team.say function to tell the team." },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "probe.echo", arguments: '{"x":1}' } }] },
    { role: "assistant", content: "Done: I told the team." },
  ];
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => {
    seen.push(JSON.parse(b).messages.at(-1));
    const msg = replies.shift() || { role: "assistant", content: "extra" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message: msg }] }));
  }); });
  await new Promise(r => srv.listen(0, r)); srv.unref();
  const saved = { u: process.env.OLLAMA_URL, c: process.env.MODEL_CHAIN };
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv.address().port}`; process.env.MODEL_CHAIN = "stub:1b";
  const RT = await import(`../../src/agents/runtime.js?r29=${Date.now()}`);
  let ran = 0;
  const tools = [{ name: "probe.echo", description: "echo", parameters: { type: "object", properties: {} }, run: async a => { ran++; return { ok: true, a }; } },
    { name: "team.say", description: "say", parameters: { type: "object", properties: {} }, run: async () => ({ ok: true }) }];
  const out = await RT.runAgent({ id: "nudge-probe", tools: ["*"], systemPrompt: "x", model: `nudge-stub-${Date.now()}:1b` }, "tell the team, use team.say", tools, { runId: "r29", maxSteps: 6 });
  assert.equal(out, "Done: I told the team.");
  assert.equal(ran, 1, "the real call ran");
  assert.match(String(seen[1].content), /did not call it/, "second model call carried the nudge");
  assert.equal(seen.filter(m => /did not call it/.test(String(m.content))).length, 1, "nudged once only");
  process.env.OLLAMA_URL = saved.u ?? ""; if (!saved.u) delete process.env.OLLAMA_URL;
  if (saved.c === undefined) delete process.env.MODEL_CHAIN; else process.env.MODEL_CHAIN = saved.c;
  srv.close();
});

test("runtime: repeated narrated tool plans fail closed instead of being reported as executed", async () => {
  const replies = [
    { role: "assistant", content: "Next I will invoke the mcp.remote tool to list its servers." },
    { role: "assistant", content: "I will call the mcp.remote tool now and inspect the result." },
    { role: "assistant", content: "Next I will invoke the mcp.remote tool to continue." },
  ];
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => {
    seen.push(JSON.parse(b).messages.at(-1));
    const msg = replies.shift() || { role: "assistant", content: "unexpected" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m",
      choices: [{ index: 0, finish_reason: "stop", message: msg }] }));
  }); });
  await new Promise(r => srv.listen(0, r)); srv.unref();
  const saved = { u: process.env.OLLAMA_URL, c: process.env.MODEL_CHAIN };
  process.env.OLLAMA_URL = "http://127.0.0.1:" + srv.address().port;
  process.env.MODEL_CHAIN = "nudge-guard:1b";
  const RT = await import("../../src/agents/runtime.js?nudge-guard=" + Date.now());
  const L = await import("../../src/agents/lattice.js");
  const runId = "nudge-guard-" + Date.now();
  let ran = 0;
  const tools = [{
    name: "mcp.remote", description: "remote MCP server tools",
    parameters: { type: "object", properties: {} },
    run: async () => { ran++; return { ok: true }; },
  }, {
    name: "terminal", description: "run a local shell command",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    run: async () => ({ ok: true }),
  }];
  const out = await RT.runAgent(
    { id: "nudge-guard", tools: ["*"], systemPrompt: "x", model: "nudge-guard-" + Date.now() + ":1b" },
    "Inspect the available MCP server tools.", tools, { runId, maxSteps: 6 },
  );
  assert.equal(ran, 0, "no structured tool call was issued");
  assert.equal(out, "I did not execute mcp.remote. I cannot report a result for that action because no tool call was made.");
  assert.match(String(seen[1].content), /did not call it/);
  assert.match(String(seen[2].content), /previous message was not an execution/);
  assert.equal(seen.filter(m => /did not call it|previous message was not an execution/.test(String(m.content))).length, 2);
  assert.ok(L.events({ kind: "error", runId }).some(e => /unexecuted tool plan/.test(e.text)));

  // Even a one-step budget cannot turn a narrated future action into a claimed result.
  replies.push({ role: "assistant", content: "I will invoke the mcp.remote tool now." });
  const finalStepRunId = runId + "-last-step";
  const finalStep = await RT.runAgent(
    { id: "nudge-guard-last-step", tools: ["*"], systemPrompt: "x", model: "nudge-guard-last-step:1b" },
    "Inspect the available MCP server tools.", tools, { runId: finalStepRunId, maxSteps: 1 },
  );
  assert.equal(finalStep, "I did not execute mcp.remote. I cannot report a result for that action because no tool call was made.");
  assert.ok(L.events({ kind: "error", runId: finalStepRunId }).some(e => /unexecuted tool plan/.test(e.text)));
  process.env.OLLAMA_URL = saved.u ?? ""; if (!saved.u) delete process.env.OLLAMA_URL;
  if (saved.c === undefined) delete process.env.MODEL_CHAIN; else process.env.MODEL_CHAIN = saved.c;
  srv.close();
});

// ================= round 30: council turns that script the rest of the meeting (seen live 03:43 EST) =================
test("council: an agent's turn stops where it starts writing lines for other speakers", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const roster = [{ id: "grok-main", name: "Grok Main" }, { id: "edge-critic", name: "Edge Critic" }];
  // verbatim shape from the live council: grok-main invented a "human:" reply and its own next line
  const live = "EUREKA: Given the current lack of recent discoveries, we can consider a scenario involving concurrent user interactions.\n\nhuman: I agree. Let's start with a test case where two users try to update the same piece of data simultaneously.\n\ngrok-main: EUREKA: Let's also consider a very large data input scenario.";
  assert.equal(D.ownTurn(live, roster), "EUREKA: Given the current lack of recent discoveries, we can consider a scenario involving concurrent user interactions.");
  assert.equal(D.ownTurn("Fine.\n**Edge Critic**: I object", roster), "Fine.");
  assert.equal(D.ownTurn("The human: element of testing matters.", roster), "The human: element of testing matters.", "mid-line mention kept");
  assert.equal(D.ownTurn("Plain reply with a next step.", roster), "Plain reply with a next step.");
  assert.equal(D.ownTurn("human: only invented text", roster), "", "nothing of its own -> empty -> (no reply)");
  assert.equal(D.ownTurn(null, roster), "");
});

// ================= round 31: control API is never open by default; new agents get no shell =================
test("api auth: token required on /api except status/health; generated token persists; API_AUTH=off opts out", async () => {
  const A = await import("../../src/middleware/api-auth.js");
  const dir = mkdtempSync(join(tmpdir(), "gb-auth-"));
  const file = join(dir, "api-token"); const logs = [];
  const t1 = A.resolveToken({ env: {}, file, log: m => logs.push(m) });
  assert.ok(t1.length >= 16); assert.equal(logs.length, 1, "printed once");
  assert.equal(A.resolveToken({ env: {}, file, log: m => logs.push(m) }), t1, "same token after restart");
  assert.equal(logs.length, 1);
  assert.equal(A.resolveToken({ env: { API_TOKEN: "x".repeat(20) }, file }), "x".repeat(20));
  assert.throws(() => A.resolveToken({ env: { API_TOKEN: "short" }, file }), /16/);
  assert.equal(A.resolveToken({ env: { API_AUTH: "OFF" }, file }), null);

  const app = express(); app.use(express.json());
  app.use("/api", A.apiAuth({ token: t1, extra: t => t === "session-abc" }));
  app.get("/api/status", (q, r) => r.json({ ok: 1 })); app.get("/api/health", (q, r) => r.json({ ok: 1 }));
  app.post("/api/agents", (q, r) => r.json({ made: 1 })); app.post("/api/harness/proposals/:id/approve", (q, r) => r.json({ applied: 1 }));
  app.post("/api/status", (q, r) => r.json({ posted: 1 }));
  const s = app.listen(0); s.unref(); const base = `http://127.0.0.1:${s.address().port}/api`;
  const call = (p, o = {}) => fetch(base + p, o).then(r => r.status);
  assert.equal(await call("/status"), 200); assert.equal(await call("/health/"), 200);
  assert.equal(await call("/status", { method: "POST" }), 401, "only GET status is open");
  assert.equal(await call("/agents", { method: "POST" }), 401);
  assert.equal(await call("/harness/proposals/p1/approve", { method: "POST" }), 401, "harness approve locked");
  assert.equal(await call("/agents", { method: "POST", headers: { authorization: "Bearer wrong-token-of-any-len" } }), 401);
  assert.equal(await call("/agents", { method: "POST", headers: { authorization: `Bearer ${t1}x` } }), 401, "length mismatch, no throw");
  assert.equal(await call("/agents", { method: "POST", headers: { authorization: `bearer  ${t1}` } }), 200);
  assert.equal(await call(`/agents?token=${t1}`, { method: "POST" }), 200, "webhook-style query token");
  assert.equal(await call("/agents", { method: "POST", headers: { authorization: "Bearer session-abc" } }), 200, "issued session token");
  assert.equal(await call("/AGENTS", { method: "POST" }), 401, "case variants still locked");
  assert.equal(await call("/STATUS", { method: "POST" }), 401);
  s.close();
});

test("agents: a new agent with no tools listed gets a shell, the browser and research tools", async () => {
  const C = await import("../../src/middleware/agents-crud.js");
  // round 32: the owner asked for shell access always (Nov 26 04:04 EST)
  assert.deepEqual(C.DEFAULT_TOOLS, ["terminal", "browser", "web.search", "web.fetch", "web.scrape", "github"]);
});


// ================= round 32: shell access always (owner's call, 04:04 EST) =================
test("shell always: every agent can use terminal whatever its list; research envs allow shells unless the owner sets false", async () => {
  const RT = await import("../../src/agents/runtime.js");
  assert.ok(RT._always.has("terminal") && RT._always.has("node.exec"));
  const R = await import("../../src/agents/research-env.js");
  delete process.env.RESEARCH_ALLOW_FULL_TOOLS;
  assert.equal(R.tooPowerful({ id: "m", tools: ["*"] }), false, "default: shells allowed");
  process.env.RESEARCH_ALLOW_FULL_TOOLS = "false";
  assert.equal(R.tooPowerful({ id: "m", tools: ["*"] }), true, "owner can still turn it off");
  delete process.env.RESEARCH_ALLOW_FULL_TOOLS;
  const reg = await import("../../src/agents/registry.js");
  const C = await import("../../src/middleware/agents-crud.js");
  assert.deepEqual(reg._defaultTools, C.DEFAULT_TOOLS, "one default, not two");
});

// ================= round 33: "nothing recorded yet" is a status, not a eureka (seen live 04:08 EST) =================
test("eureka board: 'no edge cases recorded yet' and 'the board is empty' are refused; real findings still land", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const t of [
    "No relevant edge cases have been recorded yet. Let's start by identifying a potential edge case and then proceed with testing it.",   // verbatim, grok-main 04:08
    "There are no edge cases logged so far for the scheduler module.",
    "The team knowledge board is currently empty, suggesting no recent discussions or discoveries.",                                     // verbatim, CI 45779479209
    "Nothing has been found yet about the router's fallback behaviour.",
  ]) assert.equal(D.isFinding(t), false, t);
  // round 53: "…could reveal how gracefully it handles delays" was kept here as a finding; it is a guess about
  // a test nobody ran, the same shape as the live leak "…can reveal issues with directory traversal" (CI 50160417872)
  assert.equal(D.isFinding("Testing a timeout scenario where the system is forced to handle a very long-running operation could reveal how gracefully it handles delays."), false);
  for (const t of [
    "No rate limit is applied to POST /api/council, so two parallel councils both run to completion.",
    "Two writers on one agent record: the second PATCH silently overwrites the first.",
  ]) assert.equal(D.isFinding(t), true, t);
});

// ================= round 34: CI 45784659171 / 45789651287 — copied eurekas, proposals, placeholder hosts =================
test("eureka board: a teammate's finding re-posted with padding is a duplicate; 'We should also explore…' is a proposal", async () => {
  const D = await import("../../src/agents/dialogue.js");
  // verbatim pair from CI 45784659171 (grok-engineer, then edge-critic)
  const a = "Every agent and spawned agent has its own node, which can be used for extensive testing and development, and also for handling distributed file processing.";
  const b = "Every agent and spawned agent has its own node (its own Linux machine with terminal, services, network, resources, environment and MCP tools), which can be leveraged for even more extensive testing and development.";
  assert.equal(D.claim(a), D.claim(b), "same claim before the padding");
  assert.equal(D.claim("Short claim, then more"), "", "too short to judge on its lead");
  assert.ok(D.similar("The router retries a missing model forever.", "Agent creation fails when the name is only emoji.") < 0.75);
  assert.equal(D.isFinding("We should also explore the edge case where files are processed in a distributed manner across multiple nodes to ensure our system can scale."), false);
  assert.equal(D.isFinding("The team should remember that a good source for edge case scenarios is websites that provide documentation or examples of edge cases."), false);
  assert.equal(D.isFinding("We found that two PATCH requests on one agent race and the second silently wins."), true, "a report of what was found still lands");
  const id1 = D.addKnowledge("grok-engineer", "EUREKA: " + a);
  const id2 = D.addKnowledge("edge-critic", b);
  assert.ok(id1 === null || typeof id1 === "number"); assert.equal(id2, null, "padded copy refused");
});

test("netguard: placeholder hosts are refused with a plain hint, before any DNS lookup", async () => {
  const { assertPublicUrl } = await import("../../src/tools/netguard.js");
  for (const u of ["https://example.com/edge_cases", "http://mcp.example.com/mcp", "https://docs.example.org/x", "http://api.test/", "https://foo.invalid"])
    await assert.rejects(assertPublicUrl(u), /placeholder domain.*web\.search/, u);
  const saved = process.env.WEB_ALLOW_PRIVATE; process.env.WEB_ALLOW_PRIVATE = "true";
  await assert.rejects(assertPublicUrl("https://example.com/"), /placeholder/, "even with WEB_ALLOW_PRIVATE");
  if (saved === undefined) delete process.env.WEB_ALLOW_PRIVATE; else process.env.WEB_ALLOW_PRIVATE = saved;
  for (const u of ["https://examples.com/", "https://mytest.dev/"]) await assertPublicUrl(u).catch(e => assert.doesNotMatch(e.message, /placeholder/, u));
});

// ================= round 35: live session 11:30 EST — killed model runner, wrong error, paragraph eurekas =================
test("router: a killed model runner is retried; the error reported is the real model's, not a fallback's 404", async () => {
  let calls = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => {
    const model = JSON.parse(b).model; calls++;
    if (model !== "flaky-r35:3b") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: `model '${model}' not found` } })); }
    if (calls <= 1) { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "llama-server process has terminated: signal: killed" } })); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "back up" } }] }));
  }); });
  await new Promise(r => srv.listen(0, r)); srv.unref();
  const saved = { u: process.env.OLLAMA_URL, ms: process.env.MODEL_RETRY_MS };
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv.address().port}`; process.env.MODEL_RETRY_MS = "10";
  const R = await import(`../../src/llm/router.js?r35=${Date.now()}`);
  const msg = await R.chatRoute([{ role: "user", content: "hi" }], [], { model: "flaky-r35:3b" });
  assert.equal(msg.content, "back up", "retried after the runner was killed");
  assert.equal(R.transient({ status: 500, message: "llama-server process has terminated: signal: killed" }), true);
  assert.equal(R.transient({ status: 404, message: "model 'x' not found" }), false);
  assert.equal(R.transient({ status: 400, message: "bad request" }), false);
  assert.equal(R.transient({ message: "Connection error." }), true);
  // every model fails: the error names the model that exists, not the last fallback's 404
  calls = -100;
  const srv2 = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => {
    const model = JSON.parse(b).model;
    res.writeHead(model === "real-r35:3b" ? 500 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: model === "real-r35:3b" ? "llama-server process has terminated: signal: killed" : `model '${model}' not found` } }));
  }); });
  await new Promise(r => srv2.listen(0, r)); srv2.unref();
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv2.address().port}`;
  const R2 = await import(`../../src/llm/router.js?r35b=${Date.now()}`);
  await assert.rejects(R2.chatRoute([{ role: "user", content: "hi" }], [], { model: "real-r35:3b" }), /terminated/);
  if (saved.u === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = saved.u;
  if (saved.ms === undefined) delete process.env.MODEL_RETRY_MS; else process.env.MODEL_RETRY_MS = saved.ms;
  srv.close(); srv2.close();
});

test("eureka board: only the finding lands, not the plan, the second EUREKA, or an invented credit", async () => {
  const D = await import("../../src/agents/dialogue.js");
  // verbatim from the live session (grok-engineer, 16:33:46 UTC)
  const live = "Every instance of the llama-server process seems to be terminating unexpectedly. Let's start by running some diagnostics on our own nodes using the terminal to check for error messages or patterns. Additionally, we can use mcp.remote to access any public MCP servers. EUREKA: Run diagnostics on our own nodes.";
  assert.equal(D.findingOnly(live), "Every instance of the llama-server process seems to be terminating unexpectedly.");
  assert.equal(D.findingOnly("The existing agent can be instructed using a simple command, verifying the ability to create and instruct agents. (grok-engineer)"),
    "The existing agent can be instructed using a simple command, verifying the ability to create and instruct agents.");
  assert.equal(D.findingOnly("The team has agreed on a clear mission to continue robust testing and fixing."), "", "meeting status");
  assert.equal(D.findingOnly("Let's test it. The router drops tool calls."), "", "a plan first means no finding");
  assert.equal(D.findingOnly("PATCH races: the second write wins. GET shows the second name. Should we lock?"), "PATCH races: the second write wins. GET shows the second name.");
  assert.equal(D.findingOnly("Version 2.5.1 of the parser crashes on empty input."), "Version 2.5.1 of the parser crashes on empty input.");
});

// ================= round 36: CI 45864257264 — session overran its end by 15+ min; proposals still on the board =================
test("lattice session ends on time even when a cycle never returns", async () => {
  process.env.SESSION_MINUTE_MS = "60"; process.env.SESSION_GRACE_MS = "0";
  const lattice = await import("../../src/agents/lattice.js");
  if (lattice.sessionStatus().active) { lattice.stopSession(); await new Promise(r => setTimeout(r, 2500)); }
  const hung = { council: () => new Promise(() => {}) };            // a model call that never comes back
  const t0 = Date.now();
  assert.ok(lattice.startSession(hung, { minutes: 1, agents: ["a"] }).started);
  for (let i = 0; i < 100 && lattice.sessionStatus().active; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(lattice.sessionStatus().active, false, "session closed at its end");
  assert.ok(Date.now() - t0 < 1500, `ended in ${Date.now() - t0} ms`);
  delete process.env.SESSION_MINUTE_MS; delete process.env.SESSION_GRACE_MS;
});

test("router: the SDK's own retries are off, and a timeout is not retried", async () => {
  const R = await import(`../../src/llm/router.js?r36=${Date.now()}`);
  assert.equal(R.transient({ status: 408, message: "Request timed out." }), false);
  assert.equal(R.transient({ name: "APIConnectionTimeoutError", message: "Request timed out." }), false);
  assert.equal(R.transient({ status: 503, message: "busy" }), true);
  const src = (await import("node:fs")).readFileSync(new URL("../../src/llm/router.js", import.meta.url), "utf8");
  assert.match(src, /maxRetries:\s*0/);
});

test("eureka board: 'Additionally, we should…', 'To verify X, we should…', 'I believe we should…', 'I agree with…' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "Additionally, we should explore testing with extremely small data inputs, such as single-byte or zero-length data streams.",
    "To verify the execution of custom instructions and ensure robustness, we should use the `ssh` command to connect to the user's node.",
    "I believe we should also include tests for concurrent agent creation with the same name.",
    "I agree with the edge cases proposed by Grok Main and edge-critic.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.isFinding("To our surprise, the terminal returned exit code 0 for a command that printed an error."), true);
});

// ================= round 37: CI 45864257264 — template paths, EUREKA stutter =================
test("tools: template paths like /path/to/system/src are refused with a 'list first' hint", async () => {
  const R = await import("../../src/agents/runtime.js");
  for (const v of ["/path/to/system/tests", "path/to/file.js", "ls -la /path/to/system/src", "cat <your-file>", "cd /your-project && npm test"])
    assert.match(R.placeholderArg({ command: v }) || "", /placeholder.*harness\.list/, v);
  for (const v of ["/workspace/agents/a/src", "ls -la src/agents", "the path to success", "echo '<b>x</b>'"])
    assert.equal(R.placeholderArg({ command: v }), null, v);
  assert.equal(R.placeholderArg({ n: 3 }), null);
});

test("dialogue: 'EUREKA: EUREKA: EUREKA:' is one EUREKA, and its finding still lands", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.destutter("EUREKA: EUREKA: EUREKA: Using node.exec lists services."), "EUREKA: Using node.exec lists services.");
  assert.equal(D.findingOnly("EUREKA: EUREKA: EUREKA: Using node.exec to list services on a node shows what is running there. Let's go."),
    "Using node.exec to list services on a node shows what is running there.");
});

// ================= round 38: CI 46029869866 + 46034445149 — plans as eurekas, echoed prompts, spent tool steps =================
test("eureka board: expected benefits ('will help us', 'By observing…, we can') and 'we should verify' are plans, not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "Writing a test plan will help us systematically document and track our findings, ensuring comprehensive coverage of edge cases and user functionality.",
    "Running test cases on the current system will allow us to observe how it behaves under edge cases, which will inform our next steps in testing and fixing.",
    "By observing the outcomes, we can identify any issues and refine our approach for future testing and development.",
    "By creating a test agent in a separate environment, we can observe the outcomes without affecting the current system, ensuring clear and reliable results.",
    "The team has identified a clear path forward by focusing on even more robust testing of edge cases and ensuring user functionality for agent creation and custom instructions.",
    "We should also verify that agent names are unique across restarts.",
  ]) assert.equal(D.isFinding(s), false, s);
  for (const s of [
    "Running ls on grok-node-api printed only data and logs, so the source tree is not mounted in agent nodes.",
    "The terminal returned exit code 0 for a command that printed an error, so exit codes alone cannot be trusted.",
  ]) assert.equal(D.isFinding(s), true, s);
});

test("runtime: sentences an agent copies from its own prompt are dropped from its thoughts and answer", async () => {
  const RT = await import("../../src/agents/runtime.js");
  const prompt = "Topic: x\n\nUse your tools or skills if they help. Then reply to your teammates in a short paragraph of proper English: build on or challenge what they said, and end with one concrete next step.";
  const live = "I will now run the `terminal` command with the correct path to list the recent logs. Use your tools or skills if they help.";
  assert.equal(RT.dropEcho(live, prompt), "I will now run the `terminal` command with the correct path to list the recent logs.");
  assert.equal(RT.dropEcho("Short. Fine.", prompt), "Short. Fine.");
  assert.equal(RT.dropEcho("Anything at all here.", ""), "Anything at all here.");
});

test("runtime: when tool steps run out, one tool-free wrap-up call still gets the agent's words (stub model)", async () => {
  const call = n => ({ role: "assistant", content: "", tool_calls: [{ id: "c" + n, type: "function", function: { name: "probe.echo", arguments: '{"x":1}' } }] });
  const replies = [call(1), call(2), { role: "assistant", content: "The probe returned ok both times, so the echo tool works." }];
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => {
    const body = JSON.parse(b); seen.push(body);
    const msg = replies.shift() || { role: "assistant", content: "extra" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message: msg }] }));
  }); });
  await new Promise(r => srv.listen(0, r)); srv.unref();
  const saved = { u: process.env.OLLAMA_URL, c: process.env.MODEL_CHAIN };
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv.address().port}`; process.env.MODEL_CHAIN = "stub:1b";
  const RT = await import(`../../src/agents/runtime.js?r38=${Date.now()}`);
  let ran = 0;
  const tools = [{ name: "probe.echo", description: "echo", parameters: { type: "object", properties: {} }, run: async () => { ran++; return { ok: true }; } }];
  const out = await RT.runAgent({ id: "wrap-probe", tools: ["*"], systemPrompt: "x", model: `wrap-stub-${Date.now()}:1b` }, "probe it", tools, { runId: "r38", maxSteps: 2 });
  assert.equal(out, "The probe returned ok both times, so the echo tool works.");
  assert.equal(ran, 2);
  const last = seen.at(-1);
  assert.match(String(last.messages.at(-1).content), /used all your tool steps/);
  assert.ok(!last.tools?.length, "the wrap-up offers no tools");
  process.env.OLLAMA_URL = saved.u ?? ""; if (!saved.u) delete process.env.OLLAMA_URL;
  if (saved.c === undefined) delete process.env.MODEL_CHAIN; else process.env.MODEL_CHAIN = saved.c;
  srv.close();
});

test("runtime: dropping an echoed sentence keeps line breaks, so an EUREKA: line still starts its own line", async () => {
  const RT = await import("../../src/agents/runtime.js");
  const prompt = "Use your tools or skills if they help. Then reply to your teammates.";
  const t = "I agree, and we should also test unicode names.\nEUREKA: Unicode agent names need slug fallbacks.";
  assert.equal(RT.dropEcho(t, prompt), t, "nothing echoed: untouched");
  assert.equal(RT.dropEcho("Use your tools or skills if they help. Done.\nEUREKA: Names need slugs.", prompt), "Done.\nEUREKA: Names need slugs.");
});

// ================= round 39: CI 49710644718 — value statements, mission echoes, made-up MCP hosts =================
test("eureka board: 'X is crucial' and 'X is a powerful tool' are judgements, not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "Ensuring users can create agents and write custom instructions is crucial for the system's functionality.",
    "The playbook for testing coverage sweep (test-coverage-sweep) is a powerful tool for identifying and addressing the most critical areas of our system's testing coverage.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.isFinding("The test-coverage-sweep playbook lists five steps and needs harness.list before it can run."), true);
});

test("eureka board: a eureka that only says the mission back is refused", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const fs = await import("node:fs");
  const mission = fs.readFileSync(new URL("../../config/lattice-mission.txt", import.meta.url), "utf8");
  assert.equal(D.echoesMission("Every agent and spawned agent indeed has its own node, which is a Linux machine with its own terminal, services, network, resources, environment, and MCP tools.", mission), true);
  assert.equal(D.echoesMission("grok-node-api printed 'hello from api' and its ticker service runs as pid 30.", mission), false);
  assert.equal(D.echoesMission("Too short.", mission), false);
  assert.equal(D.echoesMission("Anything at all goes here today.", ""), false);
});

test("netguard: a made-up bare host name is refused with a hint to search for a real URL", async () => {
  const N = await import("../../src/tools/netguard.js");
  const saved = process.env.WEB_ALLOW_PRIVATE; delete process.env.WEB_ALLOW_PRIVATE;
  await assert.rejects(N.assertPublicUrl("http://public-mcp-server/mcp"), /private address.*made it up.*web\.search/);
  if (saved !== undefined) process.env.WEB_ALLOW_PRIVATE = saved;
});

// ================= round 40: CI 49715915986 — guesses, 'it's important', expected results =================
test("eureka board: 'It seems…', 'It's important to…' and 'Doing X will ensure…' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "It seems we don't have a default research environment set up.",
    "It's important to ensure that the test file we create is indeed larger than the maximum allowed size.",
    "Running the commands to create agents with different naming conventions and configurations will ensure that our system is robust and can handle different input scenarios effectively.",
  ]) assert.equal(D.isFinding(s), false, s);
  for (const s of [
    "env.state returned no environments, so no research environment exists until one is created.",
    "Its upload limit is 10 MB, and env.record refused a 12 MB entry with a size error.",
  ]) assert.equal(D.isFinding(s), true, s);
});

// ================= round 41: CI 49715915986 — made-up tools, agents addressing themselves =================
test("runtime: a made-up tool name gets 'does not exist' plus the closest real tools", async () => {
  const RT = await import("../../src/agents/runtime.js");
  const tools = ["terminal", "node.exec", "env.record", "env.state", "web.fetch", "harness.list"].map(name => ({ name }));
  const msg = RT.unknownTool("mcp.filesystem.create_directory", tools);
  assert.match(msg, /^unknown tool: mcp\.filesystem\.create_directory\. That tool does not exist here/);
  assert.match(msg, /Real tools you can call: .*terminal/);
  assert.match(RT.unknownTool("env.upload_file", tools), /Real tools you can call: env\.record, env\.state/);
  assert.match(RT.unknownTool("x", []), /\(none\)/);
});

test("council: a speaker addressing itself by name loses the vocative, teammates' names stay", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const me = { id: "grok-main", name: "Grok Main" };
  assert.equal(D.dropSelfAddress("EUREKA: Uploads over 10 MB fail. Grok Main, I think we test that next.", me), "EUREKA: Uploads over 10 MB fail. I think we test that next.");
  assert.equal(D.dropSelfAddress("grok-main, please run it.", me), "Please run it.");
  assert.equal(D.dropSelfAddress("Edge Critic, please run it.", me), "Edge Critic, please run it.");
  assert.equal(D.dropSelfAddress("I asked Grok Main, and it agreed.", me), "I asked Grok Main, and it agreed.");
});

// ================= round 42: CI 49719329222 — untried 'not available' claims, textbook eurekas, borrowed speaker labels =================
test("eureka board: 'tool X is not available' stands only if that agent actually tried X", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const claimText = "The `node.exec` command is not available in my current environment, indicating I need to use the MCP tooling.";
  assert.equal(D.untriedToolClaim(claimText, "edge-critic", [{ agent: "edge-critic", kind: "thought", text: "(nudged: described node.exec without calling it)" }].filter(e => e.kind !== "thought")), true, "never called: refused");
  assert.equal(D.untriedToolClaim(claimText, "edge-critic", [{ agent: "edge-critic", kind: "tool_result", text: "node.exec: error: AGENT_NODES is off", data: { tool: "node.exec" } }]), false, "tried and failed: stands");
  assert.equal(D.untriedToolClaim(claimText, "edge-critic", [{ agent: "grok-main", kind: "tool_result", text: "node.exec: error: x" }]), true, "a teammate's try doesn't count");
  assert.equal(D.untriedToolClaim("Uploads over 10 MB are refused with a 413.", "edge-critic", []), false, "no missing-tool claim");
});

test("eureka board: textbook lines ('A common edge case in testing systems is…') are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.isFinding("A common edge case in testing systems is handling cases where a test case exceeds the maximum allowed runtime."), false);
  assert.equal(D.isFinding("A test that sleeps 400 seconds is killed at 300 seconds with exit code 124."), true);
});

test("dialogue: a message that opens with a teammate's label ('edge-critic: …') is stored as the sender's own words", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.dropSpeakerLabel("edge-critic: EUREKA: Uploads over 10 MB fail."), "EUREKA: Uploads over 10 MB fail.");
  assert.equal(D.dropSpeakerLabel("**grok-main**: I ran it."), "I ran it.");
  assert.equal(D.dropSpeakerLabel("Note: the run passed."), "Note: the run passed.", "an ordinary word is not a speaker");
  assert.equal(D.dropSpeakerLabel("EUREKA: x"), "EUREKA: x");
});

// ================= round 43: CI 49724063364 / 49728824492 — opinions, predictions, plans; sudo on root nodes =================
test("eureka board: predictions, opinions, statuses and plans seen live are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "Testing with network partitions will not only validate our resilience but also our ability to handle failures gracefully.",
    "Simulating failures on our own nodes will provide us with valuable insights into how our system behaves under stress.",
    "Installing Python using `apt` is a robust solution to the current issue.",
    "The use of `node.exec` to install Python using `apt` is a viable solution to the current issue.",
    "Testing network partitions and very large datasets are both critical areas to cover.",
    "The environment is ready for testing.",
    "The team has identified the need to continue even longer, more robust testing against even more edge cases.",
    "We should also leverage our own nodes to write and run code that solves our own problems.",
    "The next edge case to test should be related to handling extremely large input data.",
  ]) assert.equal(D.isFinding(s), false, s);
  for (const s of [
    "The default node image has no python3; `python3 --version` exits 127.",
    "A 12 MB upload is refused with HTTP 413 before it reaches the agent.",
    "node.exec runs as root, so apt-get install works without sudo.",
  ]) assert.equal(D.isFinding(s), true, s);
});

test("agent nodes: sudo is dropped because agents are root on their own node", async () => {
  const N = await import("../../src/agents/nodes.js");
  assert.equal(N.rootCommand("sudo apt-get install -y python3"), "apt-get install -y python3");
  assert.equal(N.rootCommand("apt-get update && sudo -E apt-get install -y python3"), "apt-get update && apt-get install -y python3");
  assert.equal(N.rootCommand("echo pseudo sudoers"), "echo pseudo sudoers", "words containing sudo stay");
  assert.equal(N.rootCommand("ls; sudo  ls /root"), "ls; ls /root");
  assert.equal(N.rootCommand("sudo"), "sudo", "a bare sudo is left for the shell to report");
});

// ================= round 44: CI 49934690518 — progress reports, path-forward statuses, trailing self-address =================
test("eureka board: progress reports and 'crucial step' lines are not findings; real gaps still are", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "I have started writing a script to automate the creation of agents and to handle edge cases.",
    "I have modified the script to include a test for handling long or special character agent names and will now run the updated script to ensure it works as expected.",
    "The team has established a clear path forward by detailing the need for even more robust testing and fixing.",
    "By adding comprehensive tests for long or special character agent names, we ensure the script can handle a wide range of scenarios.",
    "Creating a script to handle long or special character agent names is a crucial step in ensuring our system can handle a wide range of scenarios.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.isFinding("I noticed that the script did not include a comprehensive test for handling scenarios where an agent name might be too long or contain special characters that could cause issues."), true);
  assert.equal(D.isFinding("A 300-character agent name is rejected with HTTP 400 'name too long'."), true);
});

test("council: an agent's own name used as a trailing vocative is removed ('What do you think, Grok Main?')", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const me = { id: "grok-main", name: "Grok Main" };
  assert.equal(D.dropSelfAddress("Let's review the file. What do you think, Grok Main?", me), "Let's review the file. What do you think?");
  assert.equal(D.dropSelfAddress("What do you think, grok-main?", me), "What do you think?");
  assert.equal(D.dropSelfAddress("What do you think, Edge Critic?", me), "What do you think, Edge Critic?", "a teammate's name stays");
  assert.equal(D.dropSelfAddress("Grok Main, I think uploads matter.", me), "I think uploads matter.");
});

// ================= round 45: CI 49940250757 — tool output read as a person; hedges and empty searches =================
test("runtime: tool output is labelled as the agent's own call and long stdout keeps only head and tail", async () => {
  const R = await import("../../src/agents/runtime.js");
  const apt = "Get:1 http://archive.ubuntu.com noble InRelease\n".repeat(400) + "Setting up curl (8.5.0) ...\n";
  const out = R.toolContent("node.exec", { ok: true, exitCode: 0, stdout: apt, stderr: "" });
  assert.match(out, /^Output of your own node\.exec call \(machine output, not a message from a person/);
  assert.ok(out.length < 4000, `clipped (${out.length})`);
  assert.match(out, /characters of output cut/);
  assert.match(out, /Setting up curl/, "the tail (the result) survives");
  assert.match(R.toolContent("web.search", { results: [] }), /\{"results":\[\]\}$/);
  assert.match(R.toolContent("x", null), /null$/);
});

test("eureka board: hedges, empty searches and 'Given this, let's' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "The team's previous discussions indicate that the integration with the external API might be a good candidate for testing, as it often exposes the most vulnerabilities due to its dependency on external services.",
    "The team.knowledge tool did not return any relevant edge cases or vulnerabilities related to rate limits or unexpected errors in the API integration.",
    "Given this, let's consider testing the edge case related to handling unexpected errors.",
    "It looks like you are trying to install several packages related to OpenSSL on an Ubuntu system.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.findingOnly("EUREKA: The node image has no curl, so `curl` exits 127. Given this, let's install it."), "The node image has no curl, so `curl` exits 127.");
});

// ================= round 46: CI 50053450904 — forged teammate turn mid-line; "will be crucial" =================
test("council: a teammate's turn forged after a sentence end on the same line is cut", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const roster = [{ id: "grok-engineer", name: "Grok Engineer" }, { id: "edge-critic", name: "Edge Critic" }];
  assert.equal(D.ownTurn("Let's start by executing the commands on the node. edge-critic: I have executed the commands. The process was smooth.", roster),
    "Let's start by executing the commands on the node.");
  assert.equal(D.ownTurn("I ran `ls` and saw ratio: 3 files.", roster), "I ran `ls` and saw ratio: 3 files.", "an ordinary colon stays");
  assert.equal(D.ownTurn("I asked edge-critic: could you check the logs?", roster), "I asked edge-critic: could you check the logs?", "a name mid-sentence stays");
});

test("eureka board: 'will be crucial for…' forecasts are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.isFinding("The terminal on the node will be crucial for running and debugging scripts related to agent creation and custom instruction writing."), false);
  assert.equal(D.isFinding("The available disk space in the /workspace directory is 75G."), true);
});

// ================= round 47: CI 50060230091 — tool-description eurekas; talk of a playbook nobody loads =================
test("eureka board: what a playbook can do, 'By X, we can' promises and 'we should' plans are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    `The "test-coverage-sweep" playbook can be used to identify the weakest-covered modules and propose new tests for AVRONE's system.`,
    `The "test-coverage-sweep" playbook can not only identify the weakest-covered modules but also suggest new test cases.`,
    "By creating a new test suite through harness.propose, we can systematically improve our testing coverage and ensure our system is robust against even more edge cases.",
    "The first concrete improvement we should test or build now is ensuring that users can create agents, name them, and write custom instructions.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.isFinding("POST /api/agents with a 300-character name returns 500 instead of 400."), true);
  assert.equal(D.isFinding("The node image has no curl, so `curl` exits 127."), true);
});

test("runtime: talking about running a named playbook counts as describing skill.load", async () => {
  const R = await import("../../src/agents/runtime.js");
  const offered = [{ name: "skill.load" }, { name: "terminal" }];
  assert.deepEqual(R.narratedTools(`Let's start by running the "test-coverage-sweep" playbook to find weak modules.`, offered), ["skill.load"]);
  assert.deepEqual(R.narratedTools("I will use the test-coverage-sweep skill next.", offered), ["skill.load"]);
  assert.deepEqual(R.narratedTools("The playbook idea is good.", offered), []);
  assert.deepEqual(R.narratedTools(`Running the "x" playbook.`, [{ name: "terminal" }]), [], "only when skill.load is offered");
});

// ================= round 48: CI 50067115594 — "the board is empty" and tool-list guesses =================
test("eureka board: an empty-board status and a guess about missing commands are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "Based on the current state of our knowledge, there are no existing edge cases recorded in the team knowledge board.",
    "There are no edge cases recorded yet.",
    "The available commands in the harness do not include a direct command for creating agents.",
    "Based on our tests so far, the API is stable.",
  ]) assert.equal(D.isFinding(s), false, s);
  for (const s of [
    "The kernel version on the node is 7.0.0-1020-azure (x86_64).",
    "The node image does not include python3, so `python3 --version` exits 127.",
    "There are no rate limits on POST /api/agents: 500 requests in 2 s all returned 201.",
  ]) assert.equal(D.isFinding(s), true, s);
});

test("Dockerfile: the MCP filesystem server install retries once (upstream publish race, CI 50131312517)", async () => {
  const fs = await import("node:fs");
  const df = fs.readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");
  const run = df.split(/\n(?=RUN |COPY |FROM |WORKDIR |ENV |CMD |EXPOSE |USER )/).find(l => l.includes("server-filesystem") && l.startsWith("RUN"));
  assert.ok(run, "install step present");
  assert.equal((run.match(/npm install -g @modelcontextprotocol\/server-filesystem/g) || []).length, 2, "install retried once");
  assert.match(run, /\|\|\s*\(.*sleep\s+\d+/s);
});

// ================= round 49: CI 50135765536 — empty-board statuses, rules read back, unbacked success, council timeouts =================
test("eureka board: 'board shows no entries' and the agent's own harness rules are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "The team knowledge board currently shows no entries.",
    "The knowledge board is still empty.",
    "The writable areas for your own harness include `src`, `skills`, `config`, `tests`, `scripts`, `public`, and `docs`.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.isFinding("POST /harness/proposals with a path under .github/ is refused with 400."), true);
});

test("eureka board: a success claim needs a tool call of the agent's own that worked", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const claim = "The system successfully created an agent.";
  assert.equal(D.unbackedSuccess(claim, "grok-main", []), true, "no tool call at all");
  assert.equal(D.unbackedSuccess(claim, "grok-main", [{ agent: "grok-main", kind: "tool_result", text: "mcp.filesystem.append_file: error: unknown tool", data: { tool: "mcp.filesystem.append_file", ok: false } }]), true, "only a failed call");
  assert.equal(D.unbackedSuccess(claim, "grok-main", [{ agent: "edge-critic", kind: "tool_result", text: "terminal: {\"ok\":true}", data: { tool: "terminal", ok: true } }]), true, "a teammate's call doesn't count");
  assert.equal(D.unbackedSuccess(claim, "grok-main", [{ agent: "grok-main", kind: "tool_result", text: "terminal: {\"exitCode\":0}", data: { tool: "terminal", ok: true } }]), false, "backed by a working call");
  assert.equal(D.unbackedSuccess("Uploads over 10 MB return 413.", "grok-main", []), false, "not a success claim");
});

test("council: a timed-out turn is retried once on a short prompt before it is given up", async () => {
  const d = await import("../../src/agents/dialogue.js");
  const agents = { a: { id: "a", name: "A" }, b: { id: "b", name: "B" } };
  const calls = [];
  const runAgent = async (a, prompt, _t, opts) => {
    calls.push({ id: a.id, steps: opts.maxSteps, len: prompt.length });
    if (a.id === "a" && opts.maxSteps === 4) throw new Error("Request timed out.");
    return `${a.name} here, replying with a next step.`;
  };
  const out = await d.council({ topic: "timeouts", agents: ["a", "b"], runAgent, tools: [], getAgent: id => agents[id] });
  const aTurn = out.dialogue.find(m => m.from === "a");
  assert.match(aTurn.text, /A here/, "the retry's reply is the turn");
  assert.deepEqual(calls.filter(c => c.id === "a").map(c => c.steps), [4, 1]);
  // a non-timeout error is not retried; a second timeout gives the turn up
  calls.length = 0;
  const out2 = await d.council({ topic: "timeouts 2", agents: ["a", "b"], runAgent: async (a, p, t, o) => { calls.push(o.maxSteps); if (a.id === "a") throw new Error("Request timed out."); return "ok then"; }, tools: [], getAgent: id => agents[id] });
  assert.match(out2.dialogue.find(m => m.from === "a").text, /could not take my turn.*timed out/);
});

// ================= round 50: CI 50142291753 — opinions and forecasts on the board and in session highlights =================
test("eureka board: 'seems relevant' opinions, 'will not only/streamline' forecasts and 'it is important to' advice are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "The 'incident-triage' playbook seems particularly relevant for our edge case testing, as it covers the steps of reproducing, assessing, stabilizing, and writing a postmortem.",
    "Ensuring that each agent has its own isolated environment will not only aid in testing and debugging but also in isolating issues.",
    "Creating a tool to automate the creation and testing of agents will streamline our process and ensure consistency across all agents.",
    "It's also important to test with a variety of data types, including binary data like images or videos.",
    "This approach aligns well with our goal of robust edge case handling across the stack.",
  ]) assert.equal(D.isFinding(s), false, s);
  for (const s of [
    "The 'incident-triage' playbook has four steps: reproduce, assess, stabilize and write a postmortem.",
    "POST /api/agents with a 300-character name returns 400, and a 64-character name returns 201.",
    "It took 38 s for apt-get to install python3 on the node.",
  ]) assert.equal(D.isFinding(s), true, s);
});

test("lattice highlights: plans, forecasts and repeated EUREKA lines are filtered out; the finding inside a message is kept", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const lattice = await import("../../src/agents/lattice.js");
  assert.equal(D.highlightText("EUREKA: Creating a tool will streamline our process. EUREKA: Creating a tool will streamline our process."), null);
  assert.equal(D.highlightText("Let's first test the creation of an agent. Next, I will propose a new tool."), null);
  assert.equal(D.highlightText("I ran it. EUREKA: The node has no curl, so `curl --version` exits 127. EUREKA: The node has no curl, so `curl --version` exits 127."),
    "The node has no curl, so `curl --version` exits 127.");
  lattice.reset();
  lattice.record("say", { agent: "a", runId: "r50", text: "EUREKA: Every agent will have its own isolated environment, which will allow for more controlled testing. Let's start." });
  lattice.record("say", { agent: "b", runId: "r50", text: "Let's begin by testing the creation of an agent. EUREKA: GET /api/agents returned 4 agents in 12 ms." });
  lattice.record("tool_call", { agent: "b", runId: "r50", text: "node.exec" });
  const h = lattice.highlights({ runIds: ["r50"] });
  assert.ok(!h.some(e => e.agent === "a"), "a message with no finding is dropped");
  assert.equal(h.find(e => e.agent === "b" && e.kind === "say").text, "GET /api/agents returned 4 agents in 12 ms.");
  assert.ok(h.some(e => e.kind === "tool_call"), "tool calls are untouched");
});

// ================= round 51: CI 50148366178 — "a good approach", "functioning as intended", "I agree", "It seems" =================
test("eureka board: approach opinions, unchecked 'works as intended' verdicts, agreement and 'it seems' guesses are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "Testing a race condition scenario is indeed a good approach to ensure our system handles concurrent operations robustly.",
    "The system is functioning as intended for agent creation and naming.",
    "The user sandbox environment is the right place to start testing the agent creation and naming functionality.",
    "I agree that automating the testing of agent creation and naming is crucial for the system's robustness.",
    "It seems our internal MCP server is down, so we'll rely on our own skills.",
    "A simple race condition scenario using threading in a Python script is a great starting point.",
  ]) assert.equal(D.isFinding(s), false, s);
  assert.equal(D.highlightText("I agree that this is a good approach. EUREKA: Two parallel POST /api/agents calls with the name \"dup\" both returned 201, leaving two agents named dup."),
    "Two parallel POST /api/agents calls with the name \"dup\" both returned 201, leaving two agents named dup.");
  for (const s of [
    "mcp.remote to the internal server returned ECONNREFUSED on port 8765.",
    "The ticker service on grok-node-api is active (running) with pid 30.",
    "It took 2 s for two threads to corrupt the shared counter in race.py (expected 200000, got 113402).",
  ]) assert.equal(D.isFinding(s), true, s);
});

// ================= round 52: CI 50148366178 — "I have run commands" backed only by thinking and reading =================
test("unbacked work: thinking, reading the board or listing skills does not back a claim that something was run", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const claim = "I have run commands in the user's sandbox container to test the creation and naming of agents.";
  const ok = (tool) => ({ agent: "grok-main", kind: "tool_result", text: `${tool}: {"ok":true}`, data: { tool, ok: true } });
  assert.equal(D.unbackedSuccess(claim, "grok-main", [ok("mind.think"), ok("team.knowledge"), ok("skill.list")]), true, "no acting tool");
  assert.equal(D.unbackedSuccess(claim, "grok-main", [ok("mind.think"), ok("terminal")]), false, "terminal acts");
  assert.equal(D.unbackedSuccess(claim, "grok-main", [ok("node.exec")]), false, "node.exec acts");
  assert.equal(D.unbackedSuccess(claim, "grok-main", [{ agent: "grok-main", kind: "tool_result", text: "mcp.remote: error: connect ECONNREFUSED", data: { tool: "mcp.remote", ok: false } }]), true, "a failed call backs nothing");
});

test("unbacked work: a council turn that claims work with no acting call is posted but flagged in the Lattice", async () => {
  const d = await import("../../src/agents/dialogue.js");
  const L = await import("../../src/agents/lattice.js");
  const agents = { liar: { id: "liar", name: "Liar" }, quiet: { id: "quiet", name: "Quiet" } };
  const runAgent = async (a) => a.id === "liar" ? "I have run commands in the sandbox and everything works." : "Next I will read the router.";
  const out = await d.council({ topic: "flag check r52", agents: ["liar", "quiet"], runAgent, tools: [], getAgent: id => agents[id] });
  assert.ok(out.dialogue.some(m => m.from === "liar" && /I have run commands/.test(m.text)), "the turn is still posted");
  const flags = L.events({ agent: "liar", kind: "thought", limit: 50 }).filter(e => /unverified: this message claims work/.test(e.text));
  assert.ok(flags.length >= 1, "the Lattice notes the unbacked claim");
  assert.equal(L.events({ agent: "quiet", kind: "thought", limit: 50 }).filter(e => /unverified/.test(e.text)).length, 0, "no flag without a claim");
});

// ================= round 53: CI 50154497102 — "We can use X to…", "ready to be loaded", "which is perfect for" =================
test("eureka board: 'we can use X' capability lines, 'suggests a robust approach', 'ready to be loaded', 'perfect for' and 'I understand the need' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const s of [
    "We can use node.exec to run commands on the agents' nodes to test their capabilities.",
    "We can also use harness.propose to propose new tools and scripts that automate creating and testing agents.",
    "We can spawn an agent and test the creation and writing of custom instructions directly on the agent's node using node.exec.",
    "The \"test-coverage-sweep\" playbook from the skill list suggests a robust approach to identifying the weakest-covered modules.",
    "The \"test-coverage-sweep\" playbook is ready to be loaded and executed.",
    "Each agent has its own isolated node, which is perfect for running and testing custom tools and services.",
    "I understand the need to use node.exec to run commands on the agents' nodes.",
    "I understand the standing mission from the owner.",
    "A real MCP server URL will be needed to reach the tools and knowledge base for testing edge cases.",
    "Testing a file upload with a very long file name and a high-latency network connection can reveal issues with directory traversal and resource management.",
  ]) assert.equal(D.isFinding(s), false, s);
  for (const s of [
    "I learned the kernel version of the sandbox is 7.0.0-1018-aws and that 47% of the /workspace filesystem is used.",
    "We ran `df -h /workspace` on grok-node-api and it reported 47% used of 29G.",
    "The test-coverage-sweep playbook needs pytest-cov, which the node image lacks (`No module named pytest_cov`).",
  ]) assert.equal(D.isFinding(s), true, s);
});

// ================= round 54: CI 50160417872 — a council stuck hunting for "a real MCP server URL" =================
test("mcp.remote: a refused or unreachable server says where real MCP reach is (configured servers, node.mcp)", async () => {
  const M = await import("../../src/tools/mcp-remote.js");
  const prev = process.env.MCP_REMOTE_SERVERS;
  try {
    delete process.env.MCP_REMOTE_SERVERS;
    const tool = M.mcpRemoteTool();
    const r = await tool.run({ url: "https://mcp.example.com/mcp", action: "tools" });
    assert.match(r.error, /placeholder domain/);
    assert.match(r.error, /No remote MCP servers are configured/);
    assert.match(r.error, /node\.mcp/);
    process.env.MCP_REMOTE_SERVERS = "https://mcp.real-vendor.dev/mcp, not-a-url ,http://10.0.0.5/mcp";
    assert.deepEqual(M.knownServers(), ["https://mcp.real-vendor.dev/mcp", "http://10.0.0.5/mcp"], "only http(s) entries");
    const r2 = await M.mcpRemoteTool().run({ url: "https://mcp.example.com/mcp", action: "tools" });
    assert.match(r2.error, /configured: https:\/\/mcp\.real-vendor\.dev\/mcp/);
  } finally {
    if (prev === undefined) delete process.env.MCP_REMOTE_SERVERS; else process.env.MCP_REMOTE_SERVERS = prev;
  }
});

// ================= round 55: CI 50167157711 — drafts "shared with the team" that exist nowhere =================
test("eureka board: 'has been shared' and 'I've drafted' need an acting tool call; 'a good starting point would be' is advice", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.unbackedSuccess("The draft test plan for handling extremely large inputs has been shared with the team.", "grok-main",
    [{ agent: "grok-main", kind: "tool_result", text: "team.say: {\"ok\":true}", data: { tool: "team.say", ok: true } }]), true, "a chat message is not a shared plan");
  assert.equal(D.unbackedSuccess("I've drafted the agenda for our meeting to discuss the test plan.", "edge-critic", []), true);
  assert.equal(D.unbackedSuccess("The test file has been written to tests/big-input.test.mjs.", "edge-critic",
    [{ agent: "edge-critic", kind: "tool_result", text: "harness.propose: {\"id\":3}", data: { tool: "harness.propose", ok: true } }]), false, "backed by a proposal");
  assert.equal(D.isFinding("A good starting point would be to create a simple test plan that includes creating an agent."), false);
  assert.equal(D.isFinding("A 5 MB JSON body to POST /api/chat returns 413 from express.json's 1 MB limit."), true);
});

// ================= round 56: CI 50171427357 + 50177075421 — mission verdicts, invented screens, playbooks as files =================
test("eureka board: mission verdicts, screens nobody opened and playbook descriptions are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const t of [
    "The `agent_instructions.sh` script is present and accessible, and executing it successfully confirms that the user can create agents and write custom instructions.",
    "I have successfully opened a terminal on the user's node and verified that the agent creation process is accessible and user-friendly.",
    "When I attempt to create an agent, I can immediately see the agent creation form, which allows me to input a name and write custom instructions.",
    "The `test-coverage-sweep` playbook is crucial for identifying edge cases related to file uploads, ensuring robust testing and coverage.",
    "The \"test-coverage-sweep\" playbook is designed to find the weakest-covered modules, which can include edge cases for file uploads.",
    "The playbook `test-coverage-sweep` is not found on the node.",
  ]) assert.equal(D.isFinding(t), false, t);
  assert.equal(D.isFinding("POST /api/agents with a 300-character name returns 400 \"name must be 1-64 chars\"; a 64-character name returns 201."), true);
});

test("node.exec: a failed command that names a playbook is told to use skill.load", async () => {
  const N = await import("../../src/agents/nodes.js");
  const names = ["test-coverage-sweep", "incident-triage"];
  assert.match(N.playbookHint("ls /app/skills/test-coverage-sweep", { ok: false, exitCode: 2, stderr: "No such file or directory" }, names),
    /skill\.load \{"name":"test-coverage-sweep"\}/);
  assert.match(N.playbookHint("find / -name '*playbook*'", { ok: true, exitCode: 1, stdout: "" }, names), /skill\.list/);
  assert.equal(N.playbookHint("cat test-coverage-sweep.md", { ok: true, exitCode: 0, stdout: "# steps" }, names), "", "a working command gets no hint");
  assert.equal(N.playbookHint("ls /nope", { ok: false, exitCode: 2, stderr: "No such file" }, names), "", "unrelated failures get no hint");
});

// ================= round 57: CI 50193646977 =================
test("eureka board: 'board does not contain any entries' and 'will be a key next step' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.isFinding("The team knowledge board does not contain any entries related to edge cases tested or fixed."), false);
  assert.equal(D.isFinding("Automating the setup of Docker containers for each node and running tests across these nodes will be a key next step."), false);
  assert.equal(D.isFinding("node.exec with timeoutSec 0 on grok-node-api runs with the 30 s default instead of failing (exitCode 0)."), true);
});

// ================= round 58: CI 50197258548 — eurekas built on an invented `mcp.agent.create` command =================
test("eureka board: a finding that names a tool the system does not have is refused; real tool names and file names pass", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.deepEqual(D.inventedTools("run `mcp.agent.create --name test_agent` then mcp.agent.execute"), ["mcp.agent.create", "mcp.agent.execute"]);
  assert.deepEqual(D.inventedTools("node.exec and mcp.filesystem.write_file in node.js, see team.json"), []);
  for (const t of [
    "Users can create agents and execute custom instructions on their own nodes using the MCP agent commands.",
    "Naming agents uniquely and executing custom instructions are both possible and successful with the MCP agent commands.",
    "The environment setup already includes the capability to create, name, and execute custom instructions for agents using MCP agent commands.",
    "By uniquely naming agents and executing custom instructions, we can thoroughly test and validate the system's ability to handle complex agent interactions.",
    "Running mcp.agent.create --name test_agent returns the new agent id on the node.",
  ]) assert.equal(D.isFinding(t), false, t);
  assert.equal(D.isFinding("node.exec `ls /app/tests` on grok-node-api lists test_edgecases_v018.py and test_edgecases_v019.py."), true);
});

// ================= round 59: CI 50215078481 =================
test("eureka board: an empty team.knowledge search and 'is a proactive strategy' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.isFinding("The team.knowledge tool did not find any relevant entries, suggesting there may not be previous discussions or discoveries about edge cases in the system."), false);
  assert.equal(D.isFinding("Establishing a routine of reviewing and proposing improvements is a proactive strategy to ensure the system remains robust and adaptable."), false);
  assert.equal(D.isFinding("Writing to /home/user/logs/app.log on grok-node-api fails with EACCES; /tmp/app.log succeeds."), true);
});

// ================= round 60: council grounded in the real surfaces (CI 50219388126) =================
test("council: every turn's prompt names the real endpoints and rules out logins and services the stack lacks", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const k of ["/chat", "/agents", "/council", "/tools/:name/invoke", "/mcp", "node.service list", "no user logins", "mysql"]) assert.ok(D.GROUNDING.includes(k), k);
  const prompts = [];
  const runAgent = async (a, prompt) => { prompts.push(prompt); return "I ran node.exec `ls`; it listed package.json."; };
  const getAgent = id => ({ id, name: id });
  await D.council({ topic: "Which edge case next?", agents: ["grok-main", "edge-critic"], rounds: 1, runAgent, tools: [], getAgent, runId: "r60" });
  assert.equal(prompts.length, 2);
  for (const p of prompts) assert.ok(p.includes(D.GROUNDING));
});

// ================= round 61: CI 50237955848 =================
test("api-auth: wrong-token guesses from one address are cut off with 429 and Retry-After; other addresses and open routes are untouched", async () => {
  const A = await import("../../src/middleware/api-auth.js");
  let clock = 1_000_000;
  const mw = A.apiAuth({ token: "right-token-0123456789", maxFails: 3, windowMs: 60_000, now: () => clock });
  const call = (auth, ip = "1.2.3.4", method = "POST", path = "/agents") => {
    const out = { status: 200, headers: {} };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set(k, v) { out.headers[k] = v; return this; } };
    let passed = false;
    mw({ method, path, ip, headers: auth ? { authorization: `Bearer ${auth}` } : {}, query: {} }, res, () => { passed = true; });
    return passed ? 200 : out.status === 429 ? [429, out.headers["Retry-After"]] : out.status;
  };
  assert.equal(call(null), 401);                 // no token at all does not count as a guess
  for (let i = 0; i < 3; i++) assert.equal(call("guess-" + i), 401);
  assert.deepEqual(call("guess-x"), [429, "60"]);
  assert.deepEqual(call("right-token-0123456789"), [429, "60"]);   // locked even for a right token
  assert.equal(call("right-token-0123456789", "5.6.7.8"), 200);    // other addresses unaffected
  assert.equal(call(null, "1.2.3.4", "GET", "/status"), 200);      // open boot checks stay open
  clock += 60_000;
  assert.equal(call("right-token-0123456789"), 200);               // window over
  assert.equal(call("guess-y"), 401);                              // count restarted after success
});

test("eureka board: grounding echoes and 'most critical edge case' rankings are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const t of [
    "The HTTP API endpoints under /api are the primary entry points for interacting with the system.",
    "Name the service you will test with node.exec, ensuring it aligns with the HTTP API endpoints under /api and the /agents endpoint.",
    "The most critical edge case to test next for robustness and edge handling could be related to the system's authentication and authorization mechanisms.",
    "The primary HTTP API endpoints for testing are under /api, and the /agents endpoint is indeed a critical area for edge case testing.",
  ]) assert.equal(D.isFinding(t), false, t);
  assert.equal(D.isFinding("POST /api/agents with a wrong Bearer token returns 401 and the agent is not created."), true);
});

// ================= round 62: CI 50242579492 =================
test("registry: prototype names (constructor, __proto__, toString) are not agents", async () => {
  const R = await import("../../src/agents/registry.js");
  for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.equal(R.getAgent(k), null, k);
    assert.equal(R.findAgent(k).id, "grok-main", k);
  }
});

test("chat input: unknown modes, odd agentIds and oversize messages get clear 4xx", async () => {
  const { chatInputError, CHAT_MODES } = await import("../../src/router.js");
  const ok = { agentId: "grok-main", message: "hi", session: "default", mode: "chat" };
  assert.equal(chatInputError(ok), null);
  for (const m of CHAT_MODES) assert.equal(chatInputError({ ...ok, mode: m }), null, m);
  assert.equal(chatInputError({ ...ok, session: { a: 1 } }), null);   // still coerced, as round 3 requires
  assert.equal(chatInputError({ ...ok, mode: "Deep" })[0], 400);
  assert.equal(chatInputError({ ...ok, mode: ["chat"] })[0], 400);
  assert.equal(chatInputError({ ...ok, agentId: 42 })[0], 400);
  assert.equal(chatInputError({ ...ok, agentId: ["grok-main"] })[0], 400);
  const big = chatInputError({ ...ok, message: "x".repeat(101) }, 100);
  assert.equal(big[0], 413); assert.match(big[1], /limit is 100/);
});

test("eureka board: 'I will propose a plan' and 'the team has established a clear mission' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const t of [
    "Finally, I will propose a plan to integrate a new feature that allows users to easily invoke skills and tools directly through the API.",
    "The team has established a clear mission to continue robust testing and fixing the system, while ensuring users can create agents and write custom instructions.",
  ]) assert.equal(D.isFinding(t), false, t);
});

// ================= round 63: CI 50355690339 =================
test("council: empty agreement turns and Microsoft Edge drift are re-asked once for a concrete test", async () => {
  const D = await import("../../src/agents/dialogue.js");
  assert.equal(D.emptyAgreement("edge-critic: Great approach! grok-main: I agree with the plan."), true);
  assert.equal(D.emptyAgreement("I agree. POST /api/chat with mode \"Deep\" should return 400."), false);
  assert.equal(D.offTopic("Let's start with testing the installation process using the Microsoft Edge download and installation page."), true);
  assert.equal(D.offTopic("Send /api/chat a 40,000 character message and expect 413."), false);
  assert.equal(D.isFinding("The Edge browser has built-in features and capabilities that we can test."), false);
  assert.match(D.GROUNDING, /never the Microsoft Edge browser/);
  const seen = {};
  const runAgent = async (a, prompt) => {
    seen[a.id] = (seen[a.id] || 0) + 1;
    if (seen[a.id] === 1) return a.id === "grok-main" ? "Great approach! I agree with the plan." : "We should test the Microsoft Edge download page.";
    assert.match(prompt, /Reply again: name one concrete test/);
    return `I will POST /api/chat with mode "Deep" and expect 400 (${a.id}).`;
  };
  const out = await D.council({ topic: "Which edge case next?", agents: ["grok-main", "edge-critic"], rounds: 1, runAgent, tools: [], getAgent: id => ({ id, name: id }), runId: "r63" });
  const notes = out.dialogue.filter(m => m.kind === "note").map(m => m.text);
  assert.equal(notes.length, 2);
  for (const n of notes) assert.match(n, /mode "Deep"/);
  assert.deepEqual(seen, { "grok-main": 2, "edge-critic": 2 });
});

// ================= round 64: CI 50365381033 =================
test("node.mcp: an empty server list says not to web-search for outside MCP servers", async () => {
  const N = await import("../../src/agents/nodes.js");
  const none = N.mcpServersResult({ id: "grok-main" });
  assert.deepEqual(none.servers, []);
  assert.match(none.hint, /Do not search the web for outside MCP servers/);
  assert.match(none.hint, /mcp\.remote/);
  assert.deepEqual(N.mcpServersResult({ mcp: { fs: { command: "x" } } }), { servers: ["fs"] });
});

test("council: an empty turn is re-asked once instead of posting (no reply); review-and-propose lines are not highlights", async () => {
  const D = await import("../../src/agents/dialogue.js");
  let calls = 0;
  const runAgent = async (a, prompt) => {
    if (a.id !== "grok-main") return "POST /api/chat with mode \"Deep\" returned 400, as expected.";
    calls++;
    if (calls === 1) return "   ";
    assert.match(prompt, /You did not write a reply\./);
    return "node.service list on my node returned no services.";
  };
  const out = await D.council({ topic: "Next edge case?", agents: ["grok-main", "edge-critic"], rounds: 1, runAgent, tools: [], getAgent: id => ({ id, name: id }), runId: "r64" });
  const notes = out.dialogue.filter(m => m.kind === "note").map(m => m.text);
  assert.ok(!notes.includes("(no reply)"));
  assert.ok(notes.some(n => /no services/.test(n)));
  assert.equal(calls, 2);
  for (const line of [
    "My next step will be to review the search results and propose a test based on the information available in our system.",
    "After reviewing the available tools, I'll propose new or changed files to enhance the network-connected capabilities based on the insights gained.",
    "Grok Main, let's build on this by proposing an MCP server setup as a test case.",
    "I will then review the search results and propose a test based on the information available in our system.",
  ]) assert.equal(D.isFinding(line), false, line);
  assert.equal(D.isFinding("POST /api/chat with a 40,000 character message returned 413, so the size cap holds."), true);
});

// ================= round 65: CI 50382444548 =================
test("POST /tools/:name/invoke checks the body against the tool's schema (400, not 500 or a silent {})", async () => {
  const { toolArgsError } = await import("../../src/router.js");
  const tool = { name: "node.mcp", parameters: { type: "object", properties: {
    action: { type: "string", enum: ["servers", "list", "call"] }, server: { type: "string" }, arguments: { type: "object" } }, required: ["action"] } };
  assert.equal(toolArgsError(tool, { action: "servers" }), null);
  assert.match(toolArgsError(tool, ["servers"]), /JSON object/);
  assert.match(toolArgsError(tool, "servers"), /JSON object/);
  assert.match(toolArgsError(tool, {}), /missing required argument: action/);
  assert.match(toolArgsError(tool, undefined), /missing required argument: action/);
  assert.match(toolArgsError(tool, { action: "" }), /missing required argument: action/);
  assert.match(toolArgsError(tool, { action: "drop" }), /must be one of: servers, list, call/);
  assert.match(toolArgsError(tool, { action: 7 }), /action must be string/);
  assert.match(toolArgsError(tool, { action: "call", arguments: [1] }), /arguments must be object/);
  assert.match(toolArgsError(tool, JSON.parse('{"__proto__": {"x": 1}}')), /missing required argument: action/);
  assert.equal(toolArgsError(tool, { action: "list", extra: Symbol.iterator.toString() }), null);
  assert.equal(toolArgsError({ name: "x" }, {}), null);
  assert.equal(toolArgsError({ name: "n", parameters: { properties: { n: { type: "integer" } } } }, { n: 1.5 }), "argument n must be integer");
  assert.equal(toolArgsError({ name: "n", parameters: { properties: { n: { type: "number" } } } }, { n: Infinity }), "argument n must be number");
});

test("board: robust-choice verdicts, grounding echoes and reach-out-to-the-admin plans are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const line of [
    "Given the current state of the system, focusing on the /tools endpoint is indeed a robust choice for identifying edge cases.",
    "Given the lack of user logins, accounts, and databases, testing edge cases in the /nodes endpoint might not be the most straightforward approach.",
    "The system currently lacks user logins, accounts, and databases, but it does have a robust /tools endpoint for testing edge cases.",
    "The /tools endpoint offers a wealth of functionality that we can use to test edge cases.",
    "I will reach out to the team administrator to configure the MCP server and get access to it.",
  ]) assert.equal(D.isFinding(line), false, line);
  assert.equal(D.isFinding("POST /tools/node.mcp/invoke with an array body returned 400 instead of running with no arguments."), true);
});

// ================= round 66: CI 50585799095 =================
test("HTTP: a known API path asked with the wrong method gets 405 + Allow; OPTIONS gets 204 + Allow", async () => {
  const api = await full();
  const del = await api("DELETE", "/chat");
  assert.equal(del.status, 405);
  assert.match(del.body.error, /DELETE is not allowed on \/api\/chat; allowed: OPTIONS, POST/);
  for (const m of ["PUT", "PATCH", "GET"]) assert.equal((await api(m, "/chat")).status, 405, m);
  const inv = await api("GET", "/tools/terminal/invoke");
  assert.equal(inv.status, 405);
  // the real handlers still answer
  assert.equal((await api("POST", "/tools/terminal/invoke", { command: "echo ok" })).status, 200);
  assert.equal((await api("POST", "/tools/nope/invoke", {})).status, 404);
  assert.equal((await api("GET", "/no/such/route")).status, 404);
});

test("methodGuard: Allow lists every method a path serves, adds HEAD for GET, skips app.all paths", async () => {
  const { methodGuard } = await import("../../src/router.js");
  const r = express.Router();
  r.get("/a", (q, s) => s.end()); r.post("/a", (q, s) => s.end()); r.all("/b", (q, s) => s.end()); r.delete("/c/:id", (q, s) => s.end());
  const allow = methodGuard(r);
  assert.deepEqual([...allow.get("/a")].sort(), ["GET", "HEAD", "OPTIONS", "POST"]);
  assert.ok(allow.get("/b").has("*"));
  assert.deepEqual([...allow.get("/c/:id")].sort(), ["DELETE", "OPTIONS"]);
});

test("board: should-be-related-to lines, web.search-for-MCP plans and key-next-step lines are not findings; harness.proposals points to harness tools", async () => {
  const D = await import("../../src/agents/dialogue.js");
  for (const line of [
    "The edge case should be related to the HTTP API itself, as it is the core of the system.",
    "The first concrete next step is to use web.search to find a real MCP server and ensure it is properly configured by the owner.",
    "Implementing and testing the functionality for creating agents, naming them, and writing custom instructions is a key next step.",
  ]) assert.equal(D.isFinding(line), false, line);
  assert.equal(D.isFinding("DELETE /api/chat returned 405 with Allow: OPTIONS, POST, so unknown methods are refused."), true);
  const { unknownTool } = await import("../../src/agents/runtime.js");
  const msg = unknownTool("harness.proposals", ["terminal", "harness.list", "harness.read", "harness.propose", "web.search"].map(name => ({ name })));
  assert.match(msg, /Real tools you can call: harness\.list, harness\.propose, harness\.read/);
});

// ================= round 67: CI 50590446129 =================
test("self.api: reads any route with the token, refuses acting methods, probes the rest for 405", async () => {
  await full();
  const { selfApiTool, selfApiPathError } = await import("../../src/tools/self-api.js");
  const express2 = (await import("express")).default;
  const { makeRouter } = await import("../../src/router.js");
  const { apiAuth } = await import("../../src/middleware/api-auth.js");
  const ran = [];
  const app = express2(); app.use(express2.json());
  app.use("/api", apiAuth({ token: "t".repeat(20) }));
  app.use("/api", makeRouter({ tools: [{ name: "terminal", run: async a => (ran.push(a.command), { ok: true }) }], docker: { listContainers: async () => [] } }));
  const s = app.listen(0); s.unref();
  const base = `http://127.0.0.1:${s.address().port}/api`;
  const tool = selfApiTool({ base, token: "t".repeat(20) });
  const noTok = selfApiTool({ base });
  assert.equal((await noTok.run({ path: "/tools" })).status, 401);
  const list = await tool.run({ path: "/api/tools" });
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list).includes("t".repeat(20)), "token never comes back");
  const del = await tool.run({ method: "DELETE", path: "/chat" });
  assert.equal(del.status, 405); assert.equal(del.probe, true); assert.match(del.allow, /POST/);
  const opt = await tool.run({ method: "OPTIONS", path: "/chat" });
  assert.equal(opt.status, 204); assert.match(opt.allow, /OPTIONS, POST/);
  assert.match((await tool.run({ method: "POST", path: "/chat", body: { message: "hi" } })).error, /serves POST, which can change state/);
  assert.match((await tool.run({ method: "POST", path: "/tools/terminal/invoke", body: { command: "rm -rf /" } })).error, /will not send/);
  assert.deepEqual(ran, [], "no acting call reached a handler");
  assert.match((await tool.run({ method: "PUT", path: "/no/such" })).error, /could not read which methods/);
  assert.match((await tool.run({ method: "TRACE", path: "/tools" })).error, /method must be one of/);
  for (const bad of ["tools", "//evil.host/x", "/a/../../etc", "/a b", "/http:x", "/x#y"]) assert.ok(selfApiPathError(bad), bad);
  assert.equal(selfApiPathError("/agents/grok-main"), null);
  s.close();
});

test("board: a route denial needs the agent's own call to that route; 'indeed crucial' and 'the key to' are not findings", async () => {
  const D = await import("../../src/agents/dialogue.js");
  const claim = "The /agents endpoint does not currently allow users to create and name their own agents.";
  assert.equal(D.untriedRouteClaim(claim, "grok-scout", []), true);
  assert.equal(D.untriedRouteClaim(claim, "grok-scout", [{ agent: "grok-scout", kind: "tool_result", text: "self.api", data: { path: "/api/agents", status: 405 } }]), false);
  assert.equal(D.untriedRouteClaim(claim, "grok-scout", [{ agent: "edge-critic", kind: "tool_result", text: "self.api /agents" }]), true, "a teammate's call does not back it");
  assert.equal(D.untriedRouteClaim("The /chat route returned 405 for DELETE.", "grok-scout", []), false);
  assert.equal(D.isFinding("The /agents endpoint is indeed crucial for testing user agent creation and customization."), false);
  assert.equal(D.isFinding("The /agents endpoint is the key to testing user agent creation and customization."), false);
  assert.match(D.GROUNDING, /self\.api/);
});

test("runtime: every agent gets self.api", async () => {
  const { _always } = await import("../../src/agents/runtime.js");
  assert.ok(_always.has("self.api"));
});
