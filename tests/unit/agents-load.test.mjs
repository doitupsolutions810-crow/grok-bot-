// Load test: hundreds of custom agents (lane: edge-agents). Offline, temp roster, MAX_AGENTS raised.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

const tmp = mkdtempSync(join(tmpdir(), "grokbot-load-"));
process.env.DATA_DIR = tmp;
process.env.AGENTS_FILE = join(tmp, "agents.json");
cpSync(new URL("../../config/agents.json", import.meta.url), process.env.AGENTS_FILE);
process.env.MODEL_CHAIN = "small:1b";
process.env.MAX_AGENTS = "600";
delete process.env.MODELS_REQUIRED;

const N = Number(process.env.LOAD_N) || 400;
let base, srv, registry;
before(async () => {
  registry = await import("../../src/agents/registry.js");
  const { makeRouter } = await import("../../src/router.js");
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/api", makeRouter({ tools: [], docker: { listContainers: async () => [] } }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ errors: [err.message] }));
  srv = app.listen(0);
  base = `http://127.0.0.1:${srv.address().port}/api`;
});
after(() => srv?.close());

const call = async (method, path, body) => {
  const t = Date.now();
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await r.json().catch(() => null);
  return { status: r.status, body: json, ms: Date.now() - t };
};
const batches = async (items, size, fn) => { const out = []; for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn))); return out; };
const roster = () => JSON.parse(readFileSync(process.env.AGENTS_FILE, "utf8"));
const NAMES = ["Агент", "調査係", "Analyst", "وكيل", "Straße", "🦉 Owl", "Éclair"];
const nameOf = i => `${NAMES[i % NAMES.length]} ${i}`;

test("load: hundreds of agents — create, list, look up, rename, patch, delete in parallel", { timeout: 120000 }, async () => {
  const heap0 = process.memoryUsage().heapUsed;
  const baseline = roster().bots.length;
  const idx = Array.from({ length: N }, (_, i) => i);
  let maxMs = 0; const track = r => { maxMs = Math.max(maxMs, r.ms); return r; };

  const created = await batches(idx, 25, i => call("POST", "/agents", { name: nameOf(i), instructions: `You are number ${i}.`, trigger: `@a${i}` }).then(track));
  created.forEach((r, i) => assert.equal(r.status, 201, `create ${i}: ${JSON.stringify(r.body)}`));
  const ids = created.map(r => r.body.id);
  assert.equal(new Set(ids).size, N, "duplicate ids from parallel creates");
  assert.equal(roster().bots.length, baseline + N, "lost or duplicated writes");

  const list = await call("GET", "/agents");
  assert.ok(list.ms < 2000, `list took ${list.ms}ms`);
  assert.equal(list.body.bots.length, baseline + N);

  // look up by id, name and trigger (registry resolution used by /chat, dispatch, councils)
  for (const i of [0, 1, 7, 99, N - 1]) {
    assert.equal(registry.getAgent(ids[i])?.id, ids[i]);
    assert.equal(registry.getAgent(nameOf(i))?.id, ids[i], `by name ${nameOf(i)}`);
    assert.equal(roster().bots.find(b => b.trigger === `@a${i}`)?.id, ids[i], `by trigger @a${i}`);
  }
  const one = await call("GET", "/agents/" + encodeURIComponent(ids[5]));
  assert.equal(one.status, 200); assert.ok(one.ms < 1000);

  // parallel rename + patch
  const patched = await batches(idx, 25, i => call("PATCH", "/agents/" + encodeURIComponent(ids[i]), i % 2 ? { name: `Renamed ${nameOf(i)}` } : { job: `job ${i}`, emoji: "🧪" }).then(track));
  patched.forEach((r, i) => assert.equal(r.status, 200, `patch ${i}: ${JSON.stringify(r.body)}`));
  const after1 = roster().bots;
  assert.equal(after1.length, baseline + N);
  for (const i of [0, 1, 50, 51, N - 1]) {
    const b = after1.find(x => x.id === ids[i]);
    assert.ok(b, `agent ${i} vanished`);
    if (i % 2) assert.equal(b.name, `Renamed ${nameOf(i)}`); else assert.equal(b.job, `job ${i}`);
    assert.equal(b.instructions, `You are number ${i}.`, "patch lost a field");
  }
  assert.equal(registry.getAgent(`Renamed ${nameOf(1)}`)?.id, ids[1]);

  // a council/dispatch-style pick among many agents resolves by exact name
  const pickFrom = Array.from({ length: 10 }, (_, k) => registry.getAgent(ids[k * 37 % N]));
  pickFrom.forEach((a, k) => assert.equal(a?.id, ids[k * 37 % N]));

  // parallel delete of everything we made
  const dels = await batches(ids, 25, id => call("DELETE", "/agents/" + encodeURIComponent(id)).then(track));
  dels.forEach(r => assert.equal(r.status, 200));
  const end = roster().bots;
  assert.equal(end.length, baseline, "delete lost or kept agents");
  assert.ok(!end.some(b => ids.includes(b.id)));
  assert.ok(maxMs < 5000, `slowest single op ${maxMs}ms`);
  const grew = (process.memoryUsage().heapUsed - heap0) / 1e6;
  assert.ok(grew < 300, `heap grew ${grew.toFixed(0)}MB`);
  console.log(`load N=${N} maxOpMs=${maxMs} listMs=${list.ms} heapGrowMB=${grew.toFixed(0)}`);
});
