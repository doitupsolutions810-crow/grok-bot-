// Differential + crash-recovery tests (lane: edge-agents, round A69). Offline, temp roster.
// Reproduce with DIFF_SEED=<seed>.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, cpSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

const tmp = mkdtempSync(join(tmpdir(), "grokbot-diff-"));
process.env.DATA_DIR = tmp;
const SEEDFILE = new URL("../../config/agents.json", import.meta.url);
process.env.AGENTS_FILE = join(tmp, "base.json");
cpSync(SEEDFILE, process.env.AGENTS_FILE);
process.env.MODEL_CHAIN = "small:1b";
process.env.MAX_AGENTS = "40";
delete process.env.MODELS_REQUIRED;

const registry = await import("../../src/agents/registry.js");
const team = await import("../../src/agents/team.js");
const { makeRouter } = await import("../../src/router.js");
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
app.use((err, req, res, next) => res.status(err.status || 500).json({ errors: [err.message] }));
const srv = app.listen(0);
const base = `http://127.0.0.1:${srv.address().port}/api`;
const call = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

function prng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const NAMES = ["Агент", "調査係", "Analyst", "Straße", "🦉 Owl", "Éclair", "agent", "AGENT", "", "   ", "grok-main", "__proto__", "a".repeat(200), "x\u202Ey", "İstanbul", "istanbul"];

// Same op list through three entry points; returns the roster (volatile fields stripped).
const strip = cfg => cfg.bots.map(({ createdAt, updatedAt, ts, created, ...b }) => b);
async function runVia(kind, ops, file) {
  process.env.AGENTS_FILE = file;
  cpSync(SEEDFILE, file);
  registry.reload();
  const log = [];
  for (const op of ops) {
    if (op.t === "create") {
      let status;
      if (kind === "agents") status = (await call("POST", "/agents", op.body)).status;
      else if (kind === "bots") status = (await call("POST", "/bots", op.body)).status;
      else { try { team.createBot(op.body); status = 201; } catch { status = 400; } }
      log.push(status === 201 ? 201 : status >= 400 && status < 500 ? 4 : status);
    } else {
      // patch/delete go through the one HTTP route (the only one that exists); target resolved by index
      const bots = JSON.parse(readFileSync(file, "utf8")).bots;
      const tgt = bots[op.i % Math.max(1, bots.length)];
      if (!tgt) { log.push("none"); continue; }
      const r = op.t === "patch" ? await call("PATCH", `/agents/${encodeURIComponent(tgt.id)}`, op.body) : await call("DELETE", `/agents/${encodeURIComponent(tgt.id)}`);
      log.push(r.status);
    }
  }
  return { log, roster: strip(JSON.parse(readFileSync(file, "utf8"))) };
}

test("differential: POST /agents, POST /bots and team createBot end in the same roster", { timeout: 60000 }, async () => {
  const seeds = process.env.DIFF_SEED ? [Number(process.env.DIFF_SEED)] : [1, 2, 3, 4, 5, 6, 7, 8];
  for (const seed of seeds) {
    const rnd = prng(seed), int = n => Math.floor(rnd() * n);
    const ops = [];
    for (let i = 0; i < 40; i++) {
      const k = int(10);
      if (k < 6) ops.push({ t: "create", body: { name: NAMES[int(NAMES.length)] + (int(3) ? "" : ` ${int(4)}`), job: int(2) ? "research" : undefined, instructions: int(2) ? `Be ${int(5)}\nline2` : undefined, emoji: int(4) ? undefined : "🦉" } });
      else if (k < 8) ops.push({ t: "patch", i: int(50), body: { instructions: `patched ${int(9)}`, ...(int(2) ? { name: NAMES[int(NAMES.length)] } : {}) } });
      else ops.push({ t: "delete", i: int(50) });
    }
    const a = await runVia("agents", ops, join(tmp, `a${seed}.json`));
    const b = await runVia("bots", ops, join(tmp, `b${seed}.json`));
    const c = await runVia("team", ops, join(tmp, `c${seed}.json`));
    assert.deepEqual(b.log, a.log, `seed ${seed}: /bots status sequence differs from /agents`);
    assert.deepEqual(c.log, a.log, `seed ${seed}: createBot status sequence differs from /agents`);
    assert.deepEqual(b.roster, a.roster, `seed ${seed}: /bots roster differs`);
    assert.deepEqual(c.roster, a.roster, `seed ${seed}: createBot roster differs`);
  }
});

test("crash recovery: a write killed at any point yields the old or new roster, never a mix", () => {
  const file = join(tmp, "crash.json");
  process.env.AGENTS_FILE = file;
  cpSync(SEEDFILE, file);
  registry.reload();
  registry.readConfig();
  const rnd = prng(Number(process.env.DIFF_SEED) || 99), int = n => Math.floor(rnd() * n);
  for (let round = 0; round < 60; round++) {
    const oldCfg = registry.readConfig();
    const oldText = JSON.stringify(oldCfg);
    const next = structuredClone(oldCfg);
    next.bots.push({ id: `crash-${round}`, name: `Crash ${round}`, job: "j", instructions: "x".repeat(50) });
    const nextText = JSON.stringify(next, null, 2);
    const mode = int(4);
    const tmpf = `${file}.tmp-${process.pid}`;
    const onDisk = readFileSync(file, "utf8");
    if (mode === 0) writeFileSync(tmpf, nextText.slice(0, int(nextText.length)));      // died mid tmp write
    else if (mode === 1) writeFileSync(tmpf, nextText);                                   // died before rename
    else if (mode === 2) writeFileSync(file, nextText.slice(0, int(nextText.length)));    // torn main file (non-atomic filesystem)
    else { writeFileSync(file, nextText); }                                              // died right after rename
    registry.reload();
    const got = registry.readConfig();
    const gotText = JSON.stringify(got);
    const nextNorm = JSON.stringify(JSON.parse(nextText));
    assert.ok(gotText === oldText || gotText === nextNorm || (mode === 2 && Array.isArray(got.bots)), `round ${round} mode ${mode}: reload is neither old nor new roster`);
    if (mode !== 2) assert.equal(gotText, mode === 3 ? nextNorm : oldText, `round ${round} mode ${mode}`);
    // a stale tmp file must never break the next real write
    registry.upsertBot({ id: `after-${round}`, name: `After ${round}`, job: "j" });
    const fin = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(fin.bots.some(b => b.id === `after-${round}`), `round ${round}: write after crash lost`);
    assert.ok(fin.bots.every(b => typeof b.id === "string"), "mixed roster");
    registry.deleteBot(`after-${round}`);
    if (mode === 3) registry.deleteBot(`crash-${round}`);
    registry.reload();
  }
  assert.ok(existsSync(file));
  srv.close();
});

test("a torn roster read many times saves one corrupt copy, not one per read", async () => {
  const { readdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "grokbot-torn-"));
  const f = join(dir, "t.json");
  process.env.AGENTS_FILE = f;
  const realNow = Date.now; Date.now = () => 1_700_000_000_000; // frozen clock: same-millisecond backups must not collide
  try {
  writeFileSync(f, '{"bots":[{"id":"a"');
  for (let i = 0; i < 25; i++) registry.readConfig();
  assert.equal(readdirSync(dir).filter(n => n.includes(".corrupt-")).length, 1);
  writeFileSync(f, '{"bots":[{"id":"b"');
  registry.readConfig(); registry.readConfig();
  assert.equal(readdirSync(dir).filter(n => n.includes(".corrupt-")).length, 2);
  } finally { Date.now = realNow; }
});
