import { validateNodeConfig } from "../agents/nodes.js";
// Agent CRUD API — users create, name, and instruct their own agents.
// Writes go through the registry (single source of truth, atomic writes) and
// hot-reload it, so a new agent is usable the moment the POST returns.
//
// Agent shape: { id, name, job, instructions, model, tools, mode, trigger,
//                review, emoji }
//   name          display name (1–64 chars); the id is derived from it
//   job           one-line role, also used by chief-of-staff dispatch
//   instructions  free-form custom instructions (≤ 8000 chars), appended to the
//                 agent's system prompt on every run

import * as registry from "../agents/registry.js";

const MODELS = () => (process.env.MODELS_REQUIRED || "").split(",").map(s => s.trim()).filter(Boolean);
const MODES = ["chat", "think", "deepsearch", "squad", "deep"];
const ALL_TOOLS = [
  "*", "terminal", "browser", "web.fetch", "web.search", "web.scrape", "github", "x.search", "x.post", "imagegen",
  "rag.search", "team.ask", "team.spawn", "task.board", "skill.list", "skill.load",
  "mcp.filesystem", "mcp.git", "voice.speak", "memory.recall", "node", "mcp", "env"
];
// shell access always (owner, Nov 26): a new agent gets a shell, the browser and research tools
export { DEFAULT_TOOLS } from "../agents/registry.js";
import { DEFAULT_TOOLS } from "../agents/registry.js";
const FIELDS = ["name", "job", "instructions", "model", "tools", "mode", "trigger", "emoji", "review", "resources", "env", "network", "mcp"];
const LIMITS = { name: 64, job: 1000, instructions: 8000, emoji: 16 };
const MAX_AGENTS = (() => { const n = Number(process.env.MAX_AGENTS); return Number.isFinite(n) && process.env.MAX_AGENTS !== "" && process.env.MAX_AGENTS != null ? Math.max(0, Math.floor(n)) : 200; })();

// Latin letters NFKD leaves whole (ß, æ, ø, ł, đ, þ, œ, ı) fold to ASCII so "Straße" is "strasse", not "stra-e".
const FOLD = { "ß": "ss", "æ": "ae", "ø": "o", "ł": "l", "đ": "d", "þ": "th", "œ": "oe", "ı": "i", "ð": "d" };
export const slug = name => String(name || "").toLowerCase().replace(/[ßæøłđþœıð]/g, c => FOLD[c]).normalize("NFKD")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, "");

// Names in any script are allowed ("Агент", "調査係", "🦉 Owl"). When a name has no
// Latin letter or digit to slug, the id is "agent-" + a short stable hash of it.
function hashId(name) {
  let h = 2166136261;
  for (const ch of String(name).toLowerCase()) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return "agent-" + h.toString(36);
}
// First free id for a new name: its slug, else a hash; two names that differ only past
// the 48-char slug cut (or hash to the same id) get -2, -3… instead of a false "exists".
const NON_LATIN = /(?!\p{Script=Latin})\p{L}/u;
export function idFor(name, taken) {
  // A name with letters from a non-Latin script ("Агент 7", "調査係 Bot") gets a hash id:
  // slugging only its Latin part would drop most of the name and hand a short id
  // like "7" or "bot" that a later Latin-named agent is likelier to be addressed by.
  const base = (NON_LATIN.test(String(name)) ? "" : slug(name)) || hashId(name);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10000; n++) { const id = `${base.slice(0, 44)}-${n}`; if (!taken.has(id)) return id; }
  return `${base.slice(0, 40)}-${Date.now().toString(36)}`;
}
const len = s => [...String(s)].length;   // characters, not UTF-16 units (emoji count once)
const lc = s => String(s ?? "").toLowerCase();

// Strip control characters (keeps \n and \t) so names and prompts can't smuggle
// terminal escapes or NULs into logs, prompts, or the JSON roster.
const clean = s => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");

function normalize(body) {
  const out = {};
  for (const k of FIELDS) if (body[k] !== undefined) out[k] = body[k];
  // NFC so "é" typed two ways is one name; invisible/bidi-override characters go from text
  // fields (ZWNJ/ZWJ stay: Persian and emoji sequences need them) so lookalike names can't dodge clash checks.
  const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/g;
  for (const k of ["name", "job", "instructions", "emoji", "trigger", "model"]) {
    if (typeof out[k] === "string") out[k] = clean(out[k]).normalize("NFC").replace(k === "emoji" ? /$^/g : INVISIBLE, "").trim();
  }
  // single-line fields: a newline in a name/job would break out of the role line in the system prompt
  for (const k of ["name", "job", "emoji", "trigger", "model"]) if (typeof out[k] === "string") out[k] = out[k].replace(/\s+/g, " ");
  if (Array.isArray(out.tools)) out.tools = [...new Set(out.tools)];
  return out;
}

export function validate(a, { partial = false } = {}) {
  const errs = [];
  const has = k => !partial || a[k] !== undefined;
  if (has("name")) {
    if (typeof a.name !== "string" || !a.name || len(a.name) > LIMITS.name) errs.push(`name required (1–${LIMITS.name} chars)`);
    else if (!/[\p{L}\p{N}]/u.test(a.name)) errs.push("name must contain at least one letter or digit");
  }
  if (a.job !== undefined && (typeof a.job !== "string" || len(a.job) > LIMITS.job)) errs.push(`job must be a string (≤${LIMITS.job} chars)`);
  if (!partial && !a.job && !a.instructions) errs.push("give the agent a job or custom instructions");
  if (a.instructions !== undefined && (typeof a.instructions !== "string" || len(a.instructions) > LIMITS.instructions)) errs.push(`instructions must be a string (≤${LIMITS.instructions} chars)`);
  const models = MODELS();
  if (a.model !== undefined && a.model !== "" && (typeof a.model !== "string" || len(a.model) > 200 || (models.length && !models.includes(a.model)))) errs.push(`model must be one of: ${models.join(", ") || "(any string)"}`);
  if (a.tools !== undefined && (!Array.isArray(a.tools) || a.tools.some(t => !ALL_TOOLS.includes(t)))) errs.push(`tools must be from: ${ALL_TOOLS.join(", ")}`);
  if (a.mode !== undefined && !MODES.includes(a.mode)) errs.push(`mode must be one of: ${MODES.join("|")}`);
  if (a.trigger !== undefined && a.trigger !== "" && (typeof a.trigger !== "string" || !/^@[\w-]{1,15}$/.test(a.trigger))) errs.push("trigger must look like @handle");
  if (a.emoji !== undefined && (typeof a.emoji !== "string" || len(a.emoji) > LIMITS.emoji)) errs.push(`emoji must be a short string (≤${LIMITS.emoji} chars)`);
  if (a.review !== undefined && typeof a.review !== "boolean") errs.push("review must be true or false");
  errs.push(...validateNodeConfig(a));   // the agent's own node: resources, env, network, MCP servers
  return errs;
}

const isObj = b => b && typeof b === "object" && !Array.isArray(b);

export { MODES, ALL_TOOLS };

// One create path for every route (POST /agents and the legacy POST /bots), so neither
// can skip validation, overwrite an existing teammate, or take a core agent's id.
export function createAgent(input) { return registry.withRosterLock(() => createAgentLocked(input)); }
function createAgentLocked(input) {
  if (!isObj(input)) return { status: 400, body: { errors: ["JSON object body required"] } };
  const body = normalize(input);
  const errs = validate(body);
  if (errs.length) return { status: 400, body: { errors: errs } };
  const db = registry.readConfig();
  db.bots = db.bots || [];
  const core = db.agents || [];
  const nameTaken = db.bots.some(b => lc(b.name) === lc(body.name) || b.id === lc(body.name)) ||
    core.some(a => a.id === slug(body.name) || lc(a.name) === lc(body.name) || a.id === lc(body.name));
  if (nameTaken) return { status: 409, body: { errors: [`an agent named "${body.name}" already exists`] } };
  if (body.trigger && db.bots.some(b => lc(b.trigger) === lc(body.trigger)))
    return { status: 409, body: { errors: [`trigger ${body.trigger} is already used by another agent`] } };
  if (db.bots.length >= MAX_AGENTS) return { status: 409, body: { errors: [`agent limit reached (${MAX_AGENTS})`] } };
  const id = idFor(body.name, new Set([...db.bots.map(b => b.id), ...core.map(a => a.id)]));
  const bot = {
    id, name: body.name, job: body.job || "", instructions: body.instructions || "",
    model: body.model || "", tools: body.tools?.length ? body.tools : DEFAULT_TOOLS,
    mode: body.mode || "chat", trigger: body.trigger || "", review: !!body.review, emoji: body.emoji || "🤖",
    // the agent's own node (all optional): resource limits, env vars, network, MCP servers
    ...(body.resources ? { resources: body.resources } : {}), ...(body.env ? { env: body.env } : {}),
    ...(body.network ? { network: body.network } : {}), ...(body.mcp ? { mcp: body.mcp } : {}),
    createdAt: new Date().toISOString()
  };
  db.bots.push(bot);
  registry.writeConfig(db);
  return { status: 201, body: { ok: true, id, agent: bot } };
}

export function agentsCrud(r) {
  r.get("/agents", (req, res) => {
    const db = registry.readConfig();
    res.json({ agents: db.agents || [], bots: db.bots || [], allTools: ALL_TOOLS, modes: MODES, models: MODELS(), limits: LIMITS });
  });

  r.get("/agents/:id", (req, res) => {
    const db = registry.readConfig();
    const a = (db.agents || []).find(x => x.id === req.params.id) || (db.bots || []).find(x => x.id === req.params.id);
    if (!a) return res.status(404).json({ errors: ["no such agent"] });
    res.json({ ...a, core: (db.agents || []).some(x => x.id === a.id), effectivePrompt: registry.toAgent(a).systemPrompt });
  });

  r.post("/agents", (req, res) => {
    const out = createAgent(req.body);
    res.status(out.status).json(out.body);
  });

  r.patch("/agents/:id", (req, res) => registry.withRosterLock(() => {
    if (!isObj(req.body)) return res.status(400).json({ errors: ["JSON object body required"] });
    const db = registry.readConfig();
    if ((db.agents || []).some(a => a.id === req.params.id)) return res.status(403).json({ errors: ["core agents are read-only"] });
    const bot = (db.bots || []).find(b => b.id === req.params.id);
    if (!bot) return res.status(404).json({ errors: ["no such agent"] });
    const body = normalize(req.body);
    const errs = validate(body, { partial: true });
    if (errs.length) return res.status(400).json({ errors: errs });
    if (body.name !== undefined && (db.bots.some(b => b !== bot && (lc(b.name) === lc(body.name) || b.id === lc(body.name))) ||
        (db.agents || []).some(a => a.id === slug(body.name) || lc(a.name) === lc(body.name) || a.id === lc(body.name))))
      return res.status(409).json({ errors: [`another agent is already named "${body.name}"`] });
    if (body.trigger && db.bots.some(b => b !== bot && lc(b.trigger) === lc(body.trigger)))
      return res.status(409).json({ errors: [`trigger ${body.trigger} is already used by another agent`] });
    const job = body.job !== undefined ? body.job : bot.job, ins = body.instructions !== undefined ? body.instructions : bot.instructions;
    if (!job && !ins) return res.status(400).json({ errors: ["an agent needs a job or custom instructions; don't clear both"] });
    if (body.emoji === "") body.emoji = "🤖";
    for (const k of FIELDS) if (body[k] !== undefined) bot[k] = k === "review" ? !!body[k] : body[k];
    bot.updatedAt = new Date().toISOString();
    registry.writeConfig(db);   // id stays stable across renames, so chats and tasks keep working
    res.json({ ok: true, id: bot.id, agent: bot });
  }));

  r.delete("/agents/:id", (req, res) => registry.withRosterLock(() => {
    const db = registry.readConfig();
    if ((db.agents || []).some(a => a.id === req.params.id)) return res.status(403).json({ errors: ["core agents can't be deleted"] });
    const before = (db.bots || []).length;
    db.bots = (db.bots || []).filter(b => b.id !== req.params.id);
    if (db.bots.length === before) return res.status(404).json({ errors: ["no such agent"] });
    registry.writeConfig(db);
    res.json({ ok: true });
  }));
}
