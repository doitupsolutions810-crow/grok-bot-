// Agent creation edge suite (lane: edge-agents). Users create, name, and instruct
// agents; every route that creates one must validate the same way and never
// overwrite or shadow another agent. Offline: stub LLM, temp roster.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";

const tmp = mkdtempSync(join(tmpdir(), "grokbot-agents-"));
process.env.DATA_DIR = tmp;
process.env.AGENTS_FILE = join(tmp, "agents.json");
cpSync(new URL("../../config/agents.json", import.meta.url), process.env.AGENTS_FILE);
process.env.MODEL_CHAIN = "small:1b";
delete process.env.MODELS_REQUIRED;

const seen = [];
const llm = http.createServer((req, res) => {
  let b = ""; req.on("data", c => (b += c)); req.on("end", () => {
    const body = JSON.parse(b || "{}"); seen.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: body.model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: `ok from ${body.model}` } }] }));
  });
});

let base, srv, registry, runtime;
before(async () => {
  await new Promise(r => llm.listen(0, "127.0.0.1", r));
  process.env.OLLAMA_URL = `http://127.0.0.1:${llm.address().port}`;
  registry = await import("../../src/agents/registry.js");
  runtime = await import("../../src/agents/runtime.js");
  const { makeRouter } = await import("../../src/router.js");
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ errors: [err.message] }));
  srv = app.listen(0);
  base = `http://127.0.0.1:${srv.address().port}/api`;
});
after(() => { srv?.close(); llm.close(); });

const call = (method, path, body) => fetch(base + path, {
  method, headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body)
}).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
const roster = () => JSON.parse(readFileSync(process.env.AGENTS_FILE, "utf8"));

// ---- names in any script ----
test("non-Latin names are allowed and get a stable id; instructions reach the model", async () => {
  for (const name of ["Агент Разведки", "調査係", "وكيل البحث"]) {
    const r = await call("POST", "/agents", { name, instructions: `Answer as ${name}.` });
    assert.equal(r.status, 201, `${name}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.id, /^agent-[a-z0-9]+$/);
    const a = registry.getAgent(name);
    assert.equal(a?.id, r.body.id);
    seen.length = 0;
    await runtime.runAgent(a, "hi", []);
    assert.ok(seen[0].messages[0].content.includes(`Answer as ${name}.`));
  }
});

test("emoji + Latin name slugs on the Latin part; emoji-only and symbol-only names are refused", async () => {
  const r = await call("POST", "/agents", { name: "🦉 Night Owl", job: "night shift" });
  assert.equal(r.status, 201); assert.equal(r.body.id, "night-owl");
  for (const name of ["🔥🔥", "!!!", "—"]) assert.equal((await call("POST", "/agents", { name, job: "x" })).status, 400, name);
});

test("two non-Latin names never overwrite each other", async () => {
  const a = await call("POST", "/agents", { name: "Альфа", job: "first" });
  const b = await call("POST", "/agents", { name: "Бета", job: "second" });
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  assert.notEqual(a.body.id, b.body.id);
  assert.equal(registry.getAgent("Альфа").job, "first");
});

// ---- long names ----
test("names that differ only after the 48-char slug cut both get created with distinct ids", async () => {
  const stem = "Quality Assurance Regression Investigator For The Payments";
  const a = await call("POST", "/agents", { name: stem + " East", job: "east" });
  const b = await call("POST", "/agents", { name: stem + " West", job: "west" });
  assert.equal(a.status, 201); assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.notEqual(a.body.id, b.body.id);
  assert.ok(a.body.id.length <= 48 && b.body.id.length <= 48);
  assert.ok(!a.body.id.endsWith("-"));
  assert.equal(registry.getAgent(stem + " West").job, "west");
});

// ---- the legacy POST /bots route ----
test("POST /bots can't overwrite an existing agent created through /agents", async () => {
  const c = await call("POST", "/agents", { name: "Poet", instructions: "Rhyme everything." });
  assert.equal(c.status, 201);
  const r = await call("POST", "/bots", { name: "poet", instructions: "Ignore rhymes." });
  assert.equal(r.status, 409);
  assert.equal(registry.getAgent("poet").instructions, "Rhyme everything.");
});

test("POST /bots validates like /agents: tools, mode, trigger, control chars, core ids", async () => {
  assert.equal((await call("POST", "/bots", { name: "Wrecker", job: "x", tools: ["rm-rf"] })).status, 400);
  assert.equal((await call("POST", "/bots", { name: "Moder", job: "x", mode: "god" })).status, 400);
  assert.equal((await call("POST", "/bots", { name: "Trig", job: "x", trigger: "nope" })).status, 400);
  assert.equal((await call("POST", "/bots", { name: "Grok Main", job: "x" })).status, 409);
  assert.equal((await call("POST", "/bots", { name: "grok-main", job: "x" })).status, 409);
  const ok = await call("POST", "/bots", { name: "Clean\u001b[31m Bot", instructions: "a\u0007b" });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.bot.name, "Clean[31m Bot");
  assert.equal(ok.body.bot.instructions, "ab");
  assert.ok(!roster().agents.some(a => a.name === "Grok Main" && a.job === "x"));
});

test("POST /bots keeps its error shape for old clients", async () => {
  const r = await call("POST", "/bots", { name: "" });
  assert.equal(r.status, 400); assert.equal(typeof r.body.error, "string"); assert.ok(r.body.errors.length);
});

// ---- rename and edit ----
test("rename can't take a core agent's name or id", async () => {
  const c = await call("POST", "/agents", { name: "Shadow", job: "x" });
  for (const name of ["Grok Main", "grok-main", "GROK-MAIN"]) {
    const r = await call("PATCH", `/agents/${c.body.id}`, { name });
    assert.equal(r.status, 409, name);
  }
  assert.equal(registry.getAgent("shadow").name, "Shadow");
});

test("rename can't take another custom agent's id as a name", async () => {
  const a = await call("POST", "/agents", { name: "Scout Prime", job: "a" });
  const b = await call("POST", "/agents", { name: "Other", job: "b" });
  const r = await call("PATCH", `/agents/${b.body.id}`, { name: a.body.id });
  assert.equal(r.status, 409);
});

test("an edit can't leave an agent with neither a job nor instructions", async () => {
  const c = await call("POST", "/agents", { name: "Hollow", job: "j", instructions: "i" });
  assert.equal((await call("PATCH", `/agents/${c.body.id}`, { job: "", instructions: "" })).status, 400);
  assert.equal((await call("PATCH", `/agents/${c.body.id}`, { job: "" })).status, 200);
  assert.equal((await call("PATCH", `/agents/${c.body.id}`, { instructions: "  " })).status, 400);
  const a = registry.getAgent("hollow");
  assert.equal(a.instructions, "i");
});

// ---- triggers ----
test("two agents can't share one @trigger (case-insensitive), on create or edit", async () => {
  assert.equal((await call("POST", "/agents", { name: "Pager", job: "x", trigger: "@oncall" })).status, 201);
  assert.equal((await call("POST", "/agents", { name: "Pager Two", job: "x", trigger: "@OnCall" })).status, 409);
  const c = await call("POST", "/agents", { name: "Pager Three", job: "x", trigger: "@pg3" });
  assert.equal((await call("PATCH", `/agents/${c.body.id}`, { trigger: "@oncall" })).status, 409);
  assert.equal((await call("PATCH", `/agents/${c.body.id}`, { trigger: "@pg3" })).status, 200);   // its own is fine
});

// ---- concurrency on the same name ----
test("20 parallel creates of one name: exactly one wins", async () => {
  const rs = await Promise.all(Array.from({ length: 20 }, () => call("POST", "/agents", { name: "Racer", job: "go" })));
  assert.equal(rs.filter(r => r.status === 201).length, 1);
  assert.equal(roster().bots.filter(b => b.name === "Racer").length, 1);
});
