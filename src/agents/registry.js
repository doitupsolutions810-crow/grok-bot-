// Registry — the single source of truth for agents AND bots (config/agents.json).
// Teammates created in the console are written here and hot-reloaded, so every
// subsystem (router, team dispatch, spawn) sees the same live roster.

import { readFileSync, writeFileSync, renameSync, existsSync, copyFileSync, unlinkSync, mkdirSync, rmdirSync, statSync, constants as fsConstants } from "node:fs";

const FILE = () => process.env.AGENTS_FILE || "/app/config/agents.json";

let cache = null;

// Read tolerates a missing file (fresh install) and writes are atomic
// (tmp + rename) so a crash mid-save can never leave a half-written roster.
let lastGood = null;
let lastCorruptRaw = null;
export function readConfig() {
  if (!existsSync(FILE())) return { agents: [], bots: [], mcpServers: {} };
  const raw = readFileSync(FILE(), "utf-8");
  let cfg;
  try { cfg = JSON.parse(raw); }
  catch (e) {
    // A hand-edited or truncated roster must not take every agent down: keep a copy of
    // the broken file and keep serving the last good roster (or an empty one).
    // one copy per distinct broken content: a torn file is re-read on every request and must not fill the disk
    if (raw !== lastCorruptRaw) {
      lastCorruptRaw = raw;
      // distinct broken files within the same millisecond must not overwrite each other's backup
      let bak = `${FILE()}.corrupt-${Date.now()}`;
      for (let n = 1; n < 1000 && existsSync(bak); n++) bak = `${FILE()}.corrupt-${Date.now()}-${n}`;
      try { copyFileSync(FILE(), bak, fsConstants.COPYFILE_EXCL); } catch {}
      console.warn(`[registry] ${FILE()} is not valid JSON (${e.message}); saved a copy to ${bak}`);
    }
    return structuredClone(lastGood || { agents: [], bots: [], mcpServers: {} });
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
  if (!Array.isArray(cfg.agents)) cfg.agents = [];
  if (!Array.isArray(cfg.bots)) cfg.bots = [];
  cfg.agents = cfg.agents.filter(a => a && typeof a.id === "string");
  cfg.bots = cfg.bots.filter(b => b && typeof b.id === "string");
  // old rosters can hold the same id twice: the first one wins, so lists and lookups agree
  { const seen = new Set(); cfg.bots = cfg.bots.filter(b => !seen.has(b.id) && seen.add(b.id)); }
  // ...and the same name twice (any case/NFC form): the first wins, matching name lookups
  { const seen = new Set(); const nk = b => String(b.name || "").normalize("NFC").trim().toLowerCase();
    cfg.bots = cfg.bots.filter(b => { const k = nk(b); if (!k) return true; return !seen.has(k) && seen.add(k); }); }
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") cfg.mcpServers = {};
  lastGood = structuredClone(cfg);
  return cfg;
}
export function writeConfig(cfg) {
  const tmp = `${FILE()}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2));
    renameSync(tmp, FILE());
  } catch (e) {
    // a failed save must not litter tmp files, and the error must not leak server paths to API clients
    try { unlinkSync(tmp); } catch {}
    console.error(`[registry] could not save roster: ${e.message}`);
    const err = new Error(`could not save the agent roster (${e.code || "write failed"})`);
    err.status = 500; err.code = e.code;
    throw err;
  }
  lastGood = structuredClone(cfg);   // a torn file later must fall back to what we just wrote, not an older read
  reload();
}
export function reload() { cache = null; }

// Cross-process roster lock: two server processes sharing one agents.json would otherwise
// each read, modify and rename over the other's save (lost creates/patches). Every
// read-modify-write goes through withRosterLock: a mkdir lock directory (atomic everywhere),
// re-entrant in-process, with a stale lock (crashed holder) broken after 10s.
let lockDepth = 0;
const sleepMs = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
export function withRosterLock(fn) {
  if (lockDepth > 0) return fn();
  const dir = `${FILE()}.lock`;
  const deadline = Date.now() + 15000;
  for (;;) {
    try { mkdirSync(dir); break; }
    catch (e) {
      if (e.code !== "EEXIST") break;   // can't lock here (read-only dir etc.): proceed, the write reports its own error
      try { if (Date.now() - statSync(dir).mtimeMs > 10000) { rmdirSync(dir); continue; } } catch {}
      if (Date.now() > deadline) break; // never hang the API on a wedged lock
      sleepMs(2);
    }
  }
  lockDepth++;
  try { return fn(); }
  finally { lockDepth--; try { rmdirSync(dir); } catch {} }
}

// another process may have saved the shared roster: a changed mtime/size drops our cache
const sig = () => { try { const st = statSync(FILE()); return `${st.mtimeMs}:${st.size}`; } catch { return "none"; } };
let cacheSig = null;
export function loadAgents() {
  if (cache && cacheSig === sig()) return cache;
  cacheSig = sig();
  const cfg = readConfig();
  cache = {
    defaultModel: cfg.defaultModel || "",
    agents: Object.fromEntries((cfg.agents || []).map(a => [a.id, a])),
    bots: cfg.bots || [],
    mcpServers: cfg.mcpServers || {}
  };
  return cache;
}

export function listBots() { return loadAgents().bots; }

export function upsertBot(bot) { return withRosterLock(() => upsertBotLocked(bot)); }
function upsertBotLocked(bot) {
  const cfg = readConfig();
  cfg.bots = cfg.bots || [];
  const i = cfg.bots.findIndex(b => b.id === bot.id);
  if (i >= 0) cfg.bots[i] = { ...cfg.bots[i], ...bot };
  else cfg.bots.push(bot);
  writeConfig(cfg);
  return bot;
}

export function deleteBot(id) { return withRosterLock(() => deleteBotLocked(id)); }
function deleteBotLocked(id) {
  const cfg = readConfig();
  const before = (cfg.bots || []).length;
  cfg.bots = (cfg.bots || []).filter(b => b.id !== id);
  writeConfig(cfg);
  return (cfg.bots || []).length < before;
}

// A user-created teammate is stored as { name, job, instructions, ... }. The
// runtime only reads systemPrompt, so every lookup materializes one here —
// otherwise a custom agent's name and custom instructions never reach the model.
export const DEFAULT_TOOLS = ["terminal", "browser", "web.search", "web.fetch", "web.scrape", "github"];
export const _defaultTools = DEFAULT_TOOLS;
export function toAgent(b) {
  if (!b) return b;
  const name = String(b.name || b.id).replace(/\s+/g, " ").trim();
  const job = String(b.job || "help the team").replace(/\s+/g, " ").trim();
  const base = b.systemPrompt ||
    `You are ${name}, an always-on AI teammate. Your job: ${job}. ` +
    "Work end-to-end with your tools (shared computer: files, browser sessions, logins). " +
    "Return only finished work; ask for approval only when a decision is needed.";
  const custom = typeof b.instructions === "string" && b.instructions.trim()
    ? `\n\nCustom instructions from your owner (follow these):\n${b.instructions.trim()}` : "";
  return {
    ...b,
    id: b.id,
    name,
    systemPrompt: base + custom,
    tools: Array.isArray(b.tools) && b.tools.length ? b.tools : DEFAULT_TOOLS,
    model: b.model || "",
    mode: b.mode || "chat",
    review: !!b.review
  };
}

// Agents first, then bots (by id, or by name case-insensitively); never null —
// falls back to the chief of staff.
// own keys only: a name like "constructor" or "__proto__" must not resolve to Object.prototype
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
export function findAgent(id) {
  const { agents, bots } = loadAgents();
  const key = String(id ?? "").normalize("NFC");
  const lower = key.toLowerCase();
  const hit = own(agents, key) ||
    bots.find(b => b.id === key) || bots.find(b => b.name === key) ||
    bots.find(b => String(b.name || "").normalize("NFC").toLowerCase() === lower);
  return toAgent(hit || agents["grok-main"] || Object.values(agents)[0]);
}

// Strict lookup: null when nothing by that id/name exists (no fallback).
export function getAgent(id) {
  const { agents, bots } = loadAgents();
  const key = String(id ?? "").normalize("NFC");
  const lower = key.toLowerCase();
  const hit = own(agents, key) || bots.find(b => b.id === key) || bots.find(b => String(b.name || "").normalize("NFC").toLowerCase() === lower);
  return hit ? toAgent(hit) : null;
}
