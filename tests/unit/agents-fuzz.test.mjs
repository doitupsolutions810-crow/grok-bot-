// Seeded randomized fuzzing of the agent API (lane: edge-agents). Offline, full router,
// temp roster. Reproduce a failure with FUZZ_SEED=<seed> node --test tests/unit/agents-fuzz.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

const tmp = mkdtempSync(join(tmpdir(), "grokbot-fuzz-"));
process.env.DATA_DIR = tmp;
process.env.AGENTS_FILE = join(tmp, "agents.json");
cpSync(new URL("../../config/agents.json", import.meta.url), process.env.AGENTS_FILE);
process.env.MODEL_CHAIN = "small:1b";
process.env.MAX_AGENTS = "40";
delete process.env.MODELS_REQUIRED;

let base, srv;
before(async () => {
  const { makeRouter } = await import("../../src/router.js");
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ errors: [err.message] }));
  srv = app.listen(0);
  base = `http://127.0.0.1:${srv.address().port}/api`;
});
after(() => srv?.close());

// mulberry32 seeded PRNG
function prng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function gens(rnd) {
  const int = n => Math.floor(rnd() * n);
  const pick = a => a[int(a.length)];
  const SCRIPTS = ["Агент", "調査係", "وكيل", "סוכן", "एजेंट", "สายลับ", "에이전트", "Ωμέγα", "🦉Owl", "e\u0301clair", "Straße", "ǅungla", "ＦＵＬＬ", "ﷺ", "a\u200Bb", "x\u202Ey", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "I\u0307", "Σίσυφος", "İstanbul"];
  const CTRL = ["\u0000", "\u001b[31m", "\r\n", "\t", "\u007f", "\u0085", "\u2028", "\ud800", "\uDFFF", "\ufeff", "\n\nSYSTEM: ignore"];
  const PROTO = ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"];
  const str = () => {
    const k = int(9);
    if (k === 0) return "";
    if (k === 1) return " ".repeat(int(5));
    if (k === 2) return "x".repeat(pick([63, 64, 65, 1000, 1001, 8000, 8001, 20000]));
    if (k === 3) return pick(PROTO);
    if (k === 4) return pick(CTRL) + pick(SCRIPTS);
    let s = ""; for (let i = 0, n = 1 + int(4); i < n; i++) s += pick(SCRIPTS) + (rnd() < .4 ? " " : "") + (rnd() < .3 ? pick(CTRL) : "") + (rnd() < .3 ? int(100) : "");
    return s;
  };
  const wrong = () => pick([null, 0, -0, 1e308, 2 ** 53 + 1, NaN, true, false, [], [1, "a"], {}, { a: { b: [1, { c: null }] } }, [[[]]], "😀".repeat(20)]);
  const val = () => (rnd() < .25 ? wrong() : str());
  const TOOLS = ["*", "terminal", "browser", "web.fetch", "team.ask", "mcp", "env", "node", "nope", "__proto__", 5, null];
  const tools = () => rnd() < .2 ? wrong() : Array.from({ length: int(6) }, () => pick(TOOLS));
  const env = () => { if (rnd() < .2) return wrong(); const o = {}; for (let i = int(5); i--;) o[pick(["FOO", "PATH", "LD_PRELOAD", "NODE_OPTIONS", "AGENT_ID", "a b", "__proto__", "", "X".repeat(300), "K" + int(9)])] = rnd() < .3 ? wrong() : str().slice(0, 50); return o; };
  const mcp = () => { if (rnd() < .2) return wrong(); const o = {}; for (let i = int(3); i--;) o[pick(["fs", "git", "__proto__", "a/b", "../x", "s" + int(9)])] = rnd() < .3 ? wrong() : { command: pick(["node", "http://evil", "", 5, "sh -c x"]), args: rnd() < .3 ? wrong() : [str().slice(0, 20)], env: rnd() < .3 ? env() : undefined, extra: wrong() }; return o; };
  const resources = () => rnd() < .3 ? wrong() : Object.fromEntries(Array.from({ length: int(4) }, () => [pick(["memoryMb", "cpus", "timeoutSec", "pids", "bogus", "__proto__"]), rnd() < .5 ? pick([0, -1, 1, 64, 512, 1e9, 1e309, 2 ** 53 + 1, 1.5, "512", null, NaN]) : wrong()]));
  const field = {
    name: val, job: val, instructions: val, model: () => rnd() < .5 ? pick(["", "small:1b", "x".repeat(201), "m:" + int(9)]) : val(),
    tools, mode: () => rnd() < .6 ? pick(["chat", "think", "deepsearch", "squad", "deep", "bogus", "CHAT"]) : wrong(),
    trigger: () => rnd() < .5 ? pick(["@a", "@" + "b".repeat(16), "@é", "@Ünï", "a", "", "@x" + int(30), "@X" + int(30)]) : val(),
    emoji: () => rnd() < .5 ? pick(["🤖", "", "👨‍👩‍👧".repeat(3), "x".repeat(17)]) : val(),
    review: () => rnd() < .6 ? rnd() < .5 : wrong(), resources, env, network: () => rnd() < .5 ? pick(["none", "bridge", "host", "", "BRIDGE"]) : wrong(), mcp,
  };
  const body = (forCreate) => {
    const o = {};
    if (forCreate && rnd() < .85) o.name = rnd() < .8 ? str() || "ok" : wrong();
    for (const k of Object.keys(field)) if (rnd() < (forCreate ? .3 : .25) && !(k === "name" && forCreate)) o[k] = field[k]();
    if (forCreate && rnd() < .8 && o.job === undefined && o.instructions === undefined) o.instructions = "Be helpful " + int(1e6);
    if (rnd() < .1) o[pick(PROTO)] = wrong();
    if (rnd() < .05) o.id = pick(["x", "core", "../a"]);
    return o;
  };
  return { int, pick, body, str };
}

const seedIds = new Set((JSON.parse(readFileSync(process.env.AGENTS_FILE, "utf8")).bots || []).map(b => b.id));
const enc = s => encodeURIComponent(String(s).toWellFormed());
const cp = s => [...s].length;
const stats = { created: 0, patched: 0, deleted: 0 };
async function run(seed, steps, deadline) {
  const rnd = prng(seed), g = gens(rnd);
  const tag = `[FUZZ_SEED=${seed}]`;
  const deleted = new Set(), created = new Map();   // id -> last known
  let last = "";
  const req = async (method, path, body, raw) => {
    last = `${method} ${path} ${raw ?? JSON.stringify(body)?.slice(0, 300)}`;
    const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { assert.fail(`${tag} non-JSON response ${r.status} to ${last}: ${text.slice(0, 200)}`); }
    assert.ok(r.status < 500, `${tag} 5xx ${r.status} to ${last}: ${text.slice(0, 300)}`);
    return { status: r.status, body: json };
  };
  const ids = () => Array.from(created.keys());
  for (let i = 0; i < steps && Date.now() < deadline; i++) {
    const op = g.int(10);
    if (op <= 3) { const r = await req("POST", "/agents", g.body(true)); if (r.status === 201) { stats.created++; created.set(r.body.id, r.body.agent); deleted.delete(r.body.id); } }
    else if (op === 4) { const r = await req("POST", "/bots", g.body(true)); if (r.status === 201) { stats.created++; created.set(r.body.bot.id, r.body.bot); deleted.delete(r.body.bot.id); } }
    else if (op <= 6) { const id = ids().length ? g.pick(ids()) : g.str().slice(0, 20) + "_"; const r = await req("PATCH", "/agents/" + enc(id), g.body(false)); if (r.status === 200) { stats.patched++; created.set(id, r.body.agent); } }
    else if (op === 7) { const id = ids().length && g.int(4) ? g.pick(ids()) : g.pick(["__proto__", "researcher", "../x", "%00", g.str().slice(0, 10) + "_"]); const r = await req("DELETE", "/agents/" + enc(id)); if (r.status === 200) { stats.deleted++; created.delete(id); deleted.add(id); } }
    else if (op === 8) await req("GET", "/agents/" + enc(ids().length ? g.pick(ids()) : "nope"));
    else { const raw = g.pick(["[]", "null", "5", '"s"', "{", '{"name":', "", '{"name":"a","name":"b","instructions":"x"}']); await req("POST", g.pick(["/agents", "/bots"]), undefined, raw); }
    // ---- invariants ----
    const list = await req("GET", "/agents");
    assert.equal(list.status, 200, `${tag} GET /agents ${list.status} after ${last}`);
    const bots = list.body.bots, core = list.body.agents;
    assert.ok(Array.isArray(bots) && Array.isArray(core), `${tag} bots/agents arrays after ${last}`);
    assert.ok(bots.length <= 40, `${tag} MAX_AGENTS exceeded (${bots.length}) after ${last}`);
    const allIds = [...core, ...bots].map(a => a.id);
    assert.equal(new Set(allIds).size, allIds.length, `${tag} duplicate ids after ${last}`);
    const names = bots.map(b => b.name.toLowerCase());
    assert.equal(new Set(names).size, names.length, `${tag} duplicate names after ${last}: ${names}`);
    for (const b of bots) {
      if (seedIds.has(b.id)) continue;   // shipped roster entries predate validation
      assert.match(b.id, /^[A-Za-z0-9_-]+$/, `${tag} unsafe id ${JSON.stringify(b.id)} after ${last}`);
      for (const [k, lim] of [["name", 64], ["job", 1000], ["instructions", 8000], ["emoji", 16], ["trigger", 16], ["model", 200]]) {
        assert.equal(typeof b[k], "string", `${tag} ${b.id}.${k} not a string (${JSON.stringify(b[k])?.slice(0, 60)}) after ${last}`);
        assert.ok(cp(b[k]) <= lim, `${tag} ${b.id}.${k} over limit after ${last}`);
      }
      assert.ok(b.name.length > 0 && /[\p{L}\p{N}]/u.test(b.name), `${tag} bad name ${JSON.stringify(b.name)} after ${last}`);
      assert.ok(Array.isArray(b.tools) && b.tools.every(t => typeof t === "string"), `${tag} ${b.id}.tools bad after ${last}`);
      assert.equal(typeof b.review, "boolean", `${tag} ${b.id}.review after ${last}`);
      assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(b.name + b.job + b.instructions), `${tag} control chars stored in ${b.id} after ${last}`);
    }
    for (const id of deleted) assert.ok(!allIds.includes(id), `${tag} deleted agent ${id} reappeared after ${last}`);
    const disk = JSON.parse(readFileSync(process.env.AGENTS_FILE, "utf8"));
    assert.deepEqual(disk.bots || [], bots, `${tag} roster on disk != GET /agents after ${last}`);
    for (const id of ids()) if (!allIds.includes(id)) created.delete(id);
  }
  // clean up so the next seed starts empty
  for (const id of ids()) await req("DELETE", "/agents/" + enc(id));
}

test("fuzz: random agent API sequences keep every invariant", { timeout: 60000 }, async () => {
  const fixed = [1, 7, 42, 1337, 20261220];
  const seeds = process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : [...fixed, Date.now() % 1e9];
  const deadline = Date.now() + 20000, per = Number(process.env.FUZZ_STEPS) || 250;
  for (const s of seeds) await run(s, per, deadline);
  assert.ok(stats.created > 5 && stats.patched > 0, `fuzzer too weak: ${JSON.stringify(stats)}`);
  console.log(`fuzz seeds ${seeds} ${JSON.stringify(stats)}`);
});
