// Bot team model (named teammates + chief-of-staff dispatch) — registry-backed.
// SQLite is used ONLY for the bot-to-bot mailbox; the roster itself lives in
// config/agents.json through the registry so console edits are hot everywhere.

import Database from "better-sqlite3";
import { dataPath } from "../paths.js";
import { runAgent } from "./runtime.js";
import { post } from "./dialogue.js";
import { listBots, upsertBot, getAgent, toAgent } from "./registry.js";
export { toAgent };

const db = new Database(dataPath("bots.db"));
db.exec(`CREATE TABLE IF NOT EXISTS mailbox (
  id INTEGER PRIMARY KEY, ts TEXT, from_bot TEXT, to_bot TEXT, content TEXT, done INTEGER DEFAULT 0
)`);

export function createBot({ name, job, instructions, tools, model, mode, review, emoji, trigger }) {
  const id = String(name || "bot").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "bot";
  const bot = {
    id, name, job: job || "", instructions: instructions || "", model: model || "", mode: mode || "chat",
    review: !!review, emoji: emoji || "🤖", trigger: trigger || "",
    tools: tools?.length ? tools : ["terminal", "browser", "web.fetch"]
  };
  upsertBot(bot);
  return bot;
}

// Chief-of-staff: pick the best-matching specialist by job overlap, else the legacy grok-main ID
export function dispatch(task) {
  const bots = listBots();
  // whole-word matching ("test" no longer matches "latest"), unicode-aware, and a teammate's
  // name and custom instructions count too, so instruction-only agents can be routed to
  const words = t => new Set(String(t || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 3));
  const taskWords = words(task);
  const hits = t => [...words(t)].filter(w => taskWords.has(w)).length;
  let best = { bot: null, score: 0 };
  for (const b of bots) {
    const score = hits(b.name) * 3 + hits(b.job) * 2 + Math.min(hits(b.instructions), 3);
    if (score > best.score) best = { bot: b, score };
  }
  return best.score > 0 ? toAgent(best.bot)
    : { id: "grok-main", name: "AVRONE Main", systemPrompt: "You are AVRONE Agent Network, the chief of staff. Handle this end-to-end.", tools: ["*"], mode: "chat", review: false };
}

// Bot-to-bot messaging on the shared computer
export function sendMail(from, to, content) {
  db.prepare("INSERT INTO mailbox (ts, from_bot, to_bot, content) VALUES (datetime('now'),?,?,?)").run(from, to, content);
}
export function readMail(to) {
  const rows = db.prepare("SELECT id, from_bot, content FROM mailbox WHERE to_bot=? AND done=0").all(to);
  db.prepare("UPDATE mailbox SET done=1 WHERE to_bot=?").run(to);
  return rows;
}

// team.ask: a bot delegates to a teammate — the teammate ACTUALLY runs and answers
export function teamAskTool(getTools) {
  return {
    name: "team.ask",
    description: "Delegate a task to a teammate bot by name; they share your computer (files, browser, logins). Their finished answer is returned to you.",
    parameters: {
      type: "object",
      properties: { bot: { type: "string" }, task: { type: "string" } },
      required: ["bot", "task"]
    },
    async run({ bot, task } = {}, ctx) {
      const raw = Number(process.env.GROK_MAX_SPAWN_DEPTH);
      const max = Number.isFinite(raw) && process.env.GROK_MAX_SPAWN_DEPTH ? Math.min(Math.max(1, Math.floor(raw)), 8) : 2;
      const d = Number(ctx?.spawnDepth);
      const depth = Number.isFinite(d) && d > 0 ? Math.floor(d) : 0;
      // delegation counts as depth too, so two teammates can't ping-pong forever
      if (depth >= max) return { error: `delegation depth limit reached — answer this yourself` };
      if (typeof task !== "string" || !task.trim()) return { error: "task required" };
      const b = getAgent(bot);
      if (!b) return { error: `no teammate named ${bot}` };
      sendMail(ctx?.agent || "caller", b.id, String(task ?? ""));
      const runId = ctx?.run?.runId || "";
      try { post({ from: ctx?.agent || "caller", to: b.id, kind: "ask", text: task, runId }); } catch {}
      const answer = await runAgent(b, String(task ?? ""), getTools(), {
        runId, agentName: b.id, spawnDepth: depth + 1
      });
      try { post({ from: b.id, to: ctx?.agent || "caller", kind: "answer", text: typeof answer === "string" ? answer : JSON.stringify(answer), runId }); } catch {}
      return { delegated: true, teammate: b.id, answer };
    }
  };
}
