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
const stats = { created: 0, patched: 0, deleted: 0, shrunk: 0 };
const clone = o => JSON.parse(JSON.stringify(o));

// Ops are plain data so a failing sequence can be replayed and shrunk. `ref` selects an
// existing created id at replay time (ref % count), so removing earlier steps stays valid.
function genOps(seed, steps) {
  const rnd = prng(seed), g = gens(rnd), ops = [];
  for (let i = 0; i < steps; i++) {
    const k = g.int(10);
    if (k <= 3) ops.push({ op: "create", route: "/agents", body: g.body(true) });
    else if (k === 4) ops.push({ op: "create", route: "/bots", body: g.body(true) });
    else if (k <= 6) ops.push({ op: "patch", ref: g.int(1e6), junk: g.str().slice(0, 20) + "_", body: g.body(false) });
    else if (k === 7) ops.push({ op: "delete", ref: g.int(1e6), mode: g.int(4), junk: g.pick(["__proto__", "researcher", "../x", "%00", g.str().slice(0, 10) + "_"]) });
    else if (k === 8) ops.push({ op: "get", ref: g.int(1e6) });
    else ops.push({ op: "raw", route: g.pick(["/agents", "/bots"]), raw: g.pick(["[]", "null", "5", '"s"', "{", '{"name":', "", '{"name":"a","name":"b","instructions":"x"}']) });
  }
  return ops;
}

// Replays ops against the live router, checking invariants and an in-memory model after every
// step. Returns null on success or a failure message string.
async function replay(ops, deadline = Infinity) {
  const model = new Map();                  // id -> agent as the API last returned it (created ids only)
  const deleted = new Set();
  let last = "";
  const fail = m => `${m} after ${last}`;
  const call = async (method, path, body, raw) => {
    last = `${method} ${path} ${raw ?? JSON.stringify(body)?.slice(0, 300)}`;
    const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { return { err: `non-JSON response ${r.status} to ${last}: ${text.slice(0, 200)}` }; }
    if (r.status >= 500) return { err: `5xx ${r.status} to ${last}: ${text.slice(0, 300)}` };
    return { status: r.status, body: json };
  };
  const listBots = async () => { const l = await call("GET", "/agents"); return l.err ? l : l.status !== 200 ? { err: fail(`GET /agents ${l.status}`) } : l; };
  let before = await listBots(); if (before.err) return before.err;
  for (const o of ops) {
    if (Date.now() > deadline) break;
    const ids = Array.from(model.keys());
    let r, kind = o.op, target;
    if (kind === "create") r = await call("POST", o.route, o.body);
    else if (kind === "raw") r = await call("POST", o.route, undefined, o.raw);
    else if (kind === "patch") { target = ids.length ? ids[o.ref % ids.length] : o.junk; r = await call("PATCH", "/agents/" + enc(target), o.body); }
    else if (kind === "delete") { target = ids.length && o.mode ? ids[o.ref % ids.length] : o.junk; r = await call("DELETE", "/agents/" + enc(target)); }
    else { target = ids.length ? ids[o.ref % ids.length] : "nope"; r = await call("GET", "/agents/" + enc(target)); }
    if (r.err) return r.err;
    if (kind === "raw" && r.status === 201) kind = "create";   // valid-JSON raw bodies can legitimately create
    const after = await listBots(); if (after.err) return after.err;
    const bb = before.body.bots, ab = after.body.bots, ac = after.body.agents;
    // ---- stateful model: compare every response against the roster diff ----
    const byId = l => new Map(l.map(b => [b.id, b]));
    const B = byId(bb), A = byId(ab);
    const same = (id) => JSON.stringify(B.get(id)) === JSON.stringify(A.get(id));
    if (kind === "create" && r.status === 201) {
      const a = r.body.agent ?? r.body.bot;
      if (!a) return fail("201 without agent/bot");
      if (B.has(a.id)) return fail(`create reused existing id ${a.id}`);
      if (!A.has(a.id)) return fail(`created ${a.id} missing from roster`);
      if (JSON.stringify(A.get(a.id)) !== JSON.stringify(a)) return fail(`create response != roster entry for ${a.id}: ${JSON.stringify(a).slice(0, 200)} vs ${JSON.stringify(A.get(a.id)).slice(0, 200)}`);
      if (ab.length !== bb.length + 1) return fail(`create changed roster size ${bb.length}->${ab.length}`);
      for (const id of B.keys()) if (!same(id)) return fail(`create silently changed ${id}`);
      stats.created++; model.set(a.id, a); deleted.delete(a.id);
    } else if (kind === "patch" && r.status === 200) {
      const a = r.body.agent;
      if (!A.has(target) || JSON.stringify(A.get(target)) !== JSON.stringify(a)) return fail(`patch response != roster entry for ${target}`);
      if (a.id !== target) return fail(`patch changed id ${target} -> ${a.id}`);
      if (ab.length !== bb.length) return fail("patch changed roster size");
      for (const id of B.keys()) if (id !== target && !same(id)) return fail(`patch of ${target} silently changed ${id}`);
      stats.patched++; model.set(target, a);
    } else if (kind === "delete" && r.status === 200) {
      if (A.has(target) || !B.has(target)) return fail(`delete ${target} did not remove exactly it`);
      if (ab.length !== bb.length - 1) return fail("delete removed other agents");
      for (const id of A.keys()) if (!same(id)) return fail(`delete of ${target} silently changed ${id}`);
      stats.deleted++; model.delete(target); deleted.add(target);
    } else {
      // every other outcome (4xx, GET, raw junk) must leave the roster byte-identical
      if (JSON.stringify(bb) !== JSON.stringify(ab)) return fail(`status ${r.status} (${kind}) mutated the roster`);
      if (kind === "get" && r.status === 200 && model.has(target) && JSON.stringify(r.body.agent ?? r.body) !== JSON.stringify(A.get(target)) && !JSON.stringify(r.body).includes(JSON.stringify(A.get(target)).slice(1, 40))) return fail(`GET ${target} differs from roster`);
    }
    // ---- structural invariants ----
    if (!Array.isArray(ab) || !Array.isArray(ac)) return fail("bots/agents not arrays");
    if (ab.length > 40) return fail(`MAX_AGENTS exceeded (${ab.length})`);
    const allIds = [...ac, ...ab].map(a => a.id);
    if (new Set(allIds).size !== allIds.length) return fail("duplicate ids");
    const names = ab.map(b => b.name.toLowerCase());
    if (new Set(names).size !== names.length) return fail(`duplicate names ${names}`);
    for (const b of ab) {
      if (seedIds.has(b.id)) continue;
      if (!/^[A-Za-z0-9_-]+$/.test(b.id)) return fail(`unsafe id ${JSON.stringify(b.id)}`);
      for (const [k, lim] of [["name", 64], ["job", 1000], ["instructions", 8000], ["emoji", 16], ["trigger", 16], ["model", 200]]) {
        if (typeof b[k] !== "string") return fail(`${b.id}.${k} not a string (${JSON.stringify(b[k])?.slice(0, 60)})`);
        if (cp(b[k]) > lim) return fail(`${b.id}.${k} over limit`);
      }
      if (!(b.name.length > 0 && /[\p{L}\p{N}]/u.test(b.name))) return fail(`bad name ${JSON.stringify(b.name)}`);
      if (!(Array.isArray(b.tools) && b.tools.every(t => typeof t === "string"))) return fail(`${b.id}.tools bad`);
      if (typeof b.review !== "boolean") return fail(`${b.id}.review not boolean`);
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(b.name + b.job + b.instructions)) return fail(`control chars stored in ${b.id}`);
    }
    for (const id of deleted) if (allIds.includes(id)) return fail(`deleted agent ${id} reappeared`);
    const disk = JSON.parse(readFileSync(process.env.AGENTS_FILE, "utf8"));
    if (JSON.stringify(disk.bots || []) !== JSON.stringify(ab)) return fail("roster on disk != GET /agents");
    for (const id of model.keys()) if (!A.has(id)) model.delete(id);
    before = after;
  }
  // clean up so the next replay starts from the shipped roster
  for (const id of model.keys()) await call("DELETE", "/agents/" + enc(id));
  return null;
}

// Shrinking: drop chunks of steps (ddmin style), then drop body fields, then shorten strings,
// keeping any candidate that still fails.
async function shrink(ops, deadline) {
  const fails = async c => { const m = await replay(c, deadline); await resetRoster(); return m != null; };
  let cur = ops;
  for (let n = Math.ceil(cur.length / 2); n >= 1 && Date.now() < deadline; n = n === 1 ? 0 : Math.ceil(n / 2)) {
    for (let i = 0; i < cur.length && Date.now() < deadline;) {
      const cand = cur.slice(0, i).concat(cur.slice(i + n));
      if (cand.length && await fails(cand)) cur = cand; else i += n;
    }
  }
  for (let i = 0; i < cur.length && Date.now() < deadline; i++) {
    for (const k of Object.keys(cur[i].body || {})) {
      const c = clone(cur); delete c[i].body[k];
      if (await fails(c)) cur = c;
    }
    for (const k of Object.keys(cur[i].body || {})) {
      const v = cur[i].body[k];
      if (typeof v === "string" && v.length > 3) for (const len of [1, 3, Math.floor(v.length / 2)]) {
        const c = clone(cur); c[i].body[k] = v.slice(0, len);
        if (await fails(c)) { cur = c; break; }
      }
    }
  }
  stats.shrunk++;
  return cur;
}
async function resetRoster() {
  const l = await (await fetch(base + "/agents")).json();
  for (const b of l.bots) if (!seedIds.has(b.id)) await fetch(base + "/agents/" + enc(b.id), { method: "DELETE" });
}
async function fuzzSeed(seed, steps, deadline) {
  const ops = genOps(seed, steps);
  const msg = await replay(ops, deadline);
  if (msg == null) return;
  await resetRoster();
  const min = await shrink(ops, Math.max(deadline, Date.now() + 40000));
  assert.fail(`[FUZZ_SEED=${seed}] ${msg}\n--- minimal repro (${min.length} of ${ops.length} steps) ---\n${JSON.stringify(min, null, 1).slice(0, 4000)}`);
}

test("fuzz: random agent API sequences keep every invariant and match the model", { timeout: 90000 }, async () => {
  const fixed = [1, 7, 42, 1337, 20261220];
  const seeds = process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : [...fixed, Date.now() % 1e9];
  const deadline = Date.now() + 20000, per = Number(process.env.FUZZ_STEPS) || 250;
  for (const s of seeds) await fuzzSeed(s, per, deadline);
  assert.ok(stats.created > 5 && stats.patched > 0, `fuzzer too weak: ${JSON.stringify(stats)}`);
  console.log(`fuzz seeds ${seeds} ${JSON.stringify(stats)}`);
});

test("fuzz shrinker: reduces a failing sequence to a minimal repro (self-test)", { timeout: 60000 }, async () => {
  // Prove the shrinker works against a synthetic failure predicate, without touching the router.
  const ops = genOps(99, 60);
  const needle = ops[41];
  const failsWith = c => c.includes(needle);
  let cur = ops;
  for (let n = Math.ceil(cur.length / 2); n >= 1; n = n === 1 ? 0 : Math.ceil(n / 2))
    for (let i = 0; i < cur.length;) { const cand = cur.slice(0, i).concat(cur.slice(i + n)); if (cand.length && failsWith(cand)) cur = cand; else i += n; }
  assert.deepEqual(cur, [needle]);
});

// FUZZ_DEEP=1: many fresh random seeds until FUZZ_DEEP_SECONDS (default 240) elapse. Skipped in npm test.
test("fuzz deep: many fresh seeds", { timeout: 600000, skip: !process.env.FUZZ_DEEP }, async () => {
  const end = Date.now() + (Number(process.env.FUZZ_DEEP_SECONDS) || 240) * 1000, tried = [];
  while (Date.now() < end) {
    const seed = (Math.random() * 2 ** 31) >>> 0; tried.push(seed);
    await fuzzSeed(seed, 300, end + 60000);
  }
  console.log(`::notice title=deep fuzz::${tried.length} seeds clean (${tried.slice(0, 20).join(",")}${tried.length > 20 ? ",…" : ""}) ${JSON.stringify(stats)}`);
});
