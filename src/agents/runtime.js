// Agent loop — one REAL agent: native tool-calls, Auto Review gate, CodeX events.
// opts: { runId, agentName, spawnDepth, resume, maxSteps }
// ctx (2nd arg to every tool.run): { agent, run: { runId }, spawnDepth }
// A tool call that needs review pauses the thread (state saved via saveHeld)
// and returns { pendingApproval } — the approve route resumes it exactly once.

import { shortlist } from "./toolpick.js";
import { splitReasoning, mindContext } from "./mind.js";
import { chatRoute } from "../llm/router.js";
import { teamContext } from "./dialogue.js";
import { needsReview, createApproval, saveHeld } from "../middleware/approvals.js";
import { emit } from "./codex.js";
import * as lattice from "./lattice.js";

function parseArgs(call) {
  let a;
  try { a = JSON.parse(call?.function?.arguments || "{}"); } catch { a = { raw: call?.function?.arguments }; }
  // models sometimes emit "null", a bare string, or an array — tools always get an object
  return a && typeof a === "object" && !Array.isArray(a) ? a : { value: a };
}

// Template paths the model copied from docs ("/path/to/system/src", "<your-file>") never exist;
// say so before the tool runs, so the next step lists the real tree. Seen in CI 45864257264.
export const PLACEHOLDER = /(^|[\s"'=:(])\/?path\/to\/|<\s*(your|path|file|dir|repo)[-_ a-z]*>|\/your[-_]?(project|repo|dir|path)\b/i;
export function placeholderArg(args) {
  const hit = Object.values(args || {}).find(v => typeof v === "string" && PLACEHOLDER.test(v));
  return hit === undefined ? null : `"${String(hit).slice(0, 120)}" is a placeholder from an example, not a real path. ` +
    "List what exists first (harness.list for the code, terminal `ls` or node.exec `ls` on your node), then use a path from that list.";
}

// Seen live (CI 49715915986): agents called mcp.filesystem.create_directory / get_file_size / upload_file,
// tools that do not exist here. Say so, and name the real tools closest to what it asked for.
export function unknownTool(name, available = []) {
  const parts = n => new Set(String(n).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const want = parts(name);
  const scored = available.map(t => { const p = parts(t.name); let n = 0; for (const w of want) if (p.has(w)) n++; return [n, t.name]; })
    .sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1])).slice(0, 6).map(x => x[1]);
  return `unknown tool: ${name}. That tool does not exist here, so do not describe or retry it. ` +
    `Real tools you can call: ${scored.join(", ") || "(none)"}.`;
}

async function execTool(available, name, args, ctx, runId) {
  const tool = available.find(t => t.name === name);
  let result;
  const ph = placeholderArg(args);
  try { result = ph ? { error: ph } : tool ? await tool.run(args, ctx) : { error: unknownTool(name, available) }; }
  catch (e) { result = { error: e.message }; }
  emit(runId, "tool.result", { agent: ctx?.agent, tool: name, ok: !result?.error });
  lattice.record("tool_result", { agent: ctx?.agent, runId, text: `${name}: ${result?.error ? "error: " + result.error : JSON.stringify(result ?? null)}`, data: { tool: name, ok: !result?.error } });
  return result;
}

// Runs a batch of tool calls; pauses on the first one that needs review, remembering the
// calls after it so the resumed thread answers every tool_call_id (OpenAI-compatible
// servers reject a history that leaves a call unanswered).
async function runCalls(agent, calls, available, messages, ctx, opts) {
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const name = call?.function?.name || "";
    const args = parseArgs(call);
    emit(opts.runId, "tool.call", { agent: ctx?.agent, tool: name });
    lattice.record("tool_call", { agent: ctx?.agent, runId: opts.runId, text: name, data: { tool: name, args } });
    if (agent.review && needsReview(name, args)) {
      const id = createApproval(agent.id, name, args);
      saveHeld(id, { agent, call, rest: calls.slice(i + 1), messages, tools: available, ctx, maxSteps: opts.maxSteps });
      emit(opts.runId, "approval.pending", { agent: ctx?.agent, tool: name, id });
      return { pendingApproval: id };
    }
    const result = await execTool(available, name, args, ctx, opts.runId);
    messages.push({ role: "tool", tool_call_id: call?.id, content: toolContent(name, result) });
  }
  return null;
}

// shell access always (owner, Nov 26): every agent gets the terminal and its own node
const ALWAYS = new Set(["team.say", "team.inbox", "team.knowledge", "skill.list", "skill.load", "terminal",
  "node.exec", "node.service", "node.info", "node.mcp",
  "harness.list", "harness.grep", "harness.read", "harness.propose", "harness.proposals",
  "mind.think", "mind.journal", "mind.goals", "env.record", "env.state"]);   // own node + can improve its own harness
export const _always = ALWAYS;
function safeMind(id) { try { return mindContext(id); } catch { return ""; } }
function safeTeamContext() { try { return teamContext(); } catch { return ""; } }

// A tool call the model wrote into its text as JSON ({"name": "team.say", "arguments": {...}}),
// for a tool this agent is granted. Anything else is left as text.
export function inlineCall(content, available) {
  const text = String(content || "").trim();
  if (!text || text.length > 8000) return null;
  const m = text.match(/^(?:```(?:json)?\s*)?(\{[\s\S]*\})(?:\s*```)?$/);
  if (!m) return null;
  let o; try { o = JSON.parse(m[1]); } catch { return null; }
  const name = o?.name ?? o?.function?.name ?? o?.tool;
  let args = o?.arguments ?? o?.parameters ?? o?.function?.arguments ?? o?.args ?? {};
  if (typeof args === "string") { try { args = JSON.parse(args); } catch { return null; } }
  if (typeof name !== "string" || !args || typeof args !== "object" || Array.isArray(args)) return null;
  if (!available.some(t => t.name === name)) return null;
  return { id: `inline-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

// Offered tools the text says it is calling ("team.say: ...", "I'll use the team.ask function",
// "call web.search(...)") without a real call. Mentions in passing are not counted.
// CI 50585793538: after a plain nudge net-scout and grok-main pasted a whole JS/Python script into the team
// channel ("Here is the final step to run the script using `node.exec`: …") instead of calling it. The nudge
// now shows the exact call shape from the tool's own schema and says not to paste code.
export function nudgeText(named, offered = []) {
  const shapes = named.slice(0, 2).filter(n => offered.some(x => x.name === n)).map(n => {
    const t = offered.find(x => x.name === n);
    const req = t?.parameters?.required?.length ? t.parameters.required : Object.keys(t?.parameters?.properties || {}).slice(0, 2);
    return `${n} ${JSON.stringify(Object.fromEntries(req.map(k => [k, "…"])))}`;
  });
  return `You described using ${named.join(", ")} but did not call it. If you need it, call the tool now as a real tool call` +
    (shapes.length ? ` (${shapes.join("; ")})` : "") + ". Do not paste code or scripts into your answer: a script only runs when you call the tool with it. " +
    "Otherwise give your final answer without describing tool calls.";
}

export function narratedTools(content, offered) {
  const text = String(content || "");
  if (!text) return [];
  const out = [];
  for (const t of offered) {
    const n = t.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(\\b${n}\\s*[:(]|\\b(use|call|invoke|run)\\s+(the\\s+)?\`?${n}\`?(\\s+(function|tool))?\\b)`, "i");
    if (re.test(text)) out.push(t.name);
  }
  // CI 50060230091: every agent said "Let's start by running the \"test-coverage-sweep\" playbook" for a
  // whole session and no one ever loaded it. Talking about running a named playbook means skill.load.
  if (!out.includes("skill.load") && offered.some(t => t.name === "skill.load") &&
      /\b(run|running|use|using|start with|starting with|execute|executing|load|loading)\s+(the\s+)?["'`\u201c]?[a-z0-9][a-z0-9-]*["'`\u201d]?\s+(playbook|skill)\b/i.test(text)) out.push("skill.load");
  return out;
}

// Seen live (CI 46034445149): a 3B model repeated its own instructions ("Use your tools or skills if
// they help. Then reply to your teammates…") inside its thought. A sentence the agent was given is
// not something it thought: drop sentences of the reply that appear word for word in its prompt.
const norm = s => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export function dropEcho(text, prompt) {
  const t = String(text ?? ""), p = norm(prompt);
  if (!t.trim() || p.length < 25) return t.trim();
  // split keeping each separator, so line breaks (and "EUREKA:" lines) survive untouched
  const parts = t.trim().split(/((?<=[.!?])\s+)/);
  let out = "", dropped = false;
  for (let i = 0; i < parts.length; i += 2) {
    const n = norm(parts[i]);
    if (n.length >= 25 && p.includes(n)) { dropped = true; continue; }
    out += parts[i] + (parts[i + 1] ?? "");
  }
  return dropped ? out.trim() : t.trim();
}

// Seen live (CI 46034445149): "(I used all my tool steps this round without writing a reply.)".
// When the step budget runs out, ask once more with no tools offered, so the turn still ends in words.
export const WRAP_UP = "You have used all your tool steps. Give your final answer now in plain English, " +
  "based on what your tools returned. Do not call or describe any tool.";

export async function runAgent(agent, userMessage, tools, opts = {}) {
  const { maxSteps = 8, resume = null } = opts;
  const ctx = opts.ctx || {
    agent: opts.agentName || agent.id,
    run: { runId: opts.runId },
    spawnDepth: opts.spawnDepth ?? 0,
    nodeKey: opts.nodeKey || undefined,       // spawned subagents run on their own ephemeral node
    envId: opts.envId || undefined            // long-horizon research environment this run works in
  };
  const messages = resume || [
    // every agent gets the plain-English team style + the newest team discoveries
    { role: "system", content: [agent.systemPrompt || "You are a helpful AI teammate.", safeTeamContext(), safeMind(opts.agentName || agent.id)].filter(Boolean).join("\n\n") },
    { role: "user", content: String(userMessage ?? "") }
  ];
  // tools: ["*"] grants the full live toolset
  // the team channel and skill playbooks are every agent's birthright, whatever its whitelist
  const available = agent.tools?.includes("*")
    ? tools
    : tools.filter(t => ALWAYS.has(t.name) || agent.tools?.includes(t.name) || agent.tools?.includes(t.name.split(".")[0]));

  // offer a small model only the tools that fit this request (all granted tools stay executable)
  const lastUser = [...messages].reverse().find(m => m.role === "user")?.content;
  const offered = shortlist(available, typeof lastUser === "string" ? lastUser : String(userMessage ?? ""));

  // the Lattice follows every agent: what it was asked, what it thinks, what it does
  if (!resume) lattice.record("prompt", { agent: ctx.agent, runId: opts.runId, text: String(userMessage ?? ""),
    data: { system: String(agent.systemPrompt || "").slice(0, 300), tools: offered.map(t => t.name), granted: available.length,
      // the owner's custom instructions sit after the base prompt, past the 300-char cut: record that they reached the model
      custom: typeof agent.instructions === "string" && agent.instructions.trim() && String(agent.systemPrompt || "").includes(agent.instructions.trim())
        ? agent.instructions.trim().slice(0, 200) : "" } });

  let nudged = false;
  for (let step = 0; step < maxSteps; step++) {
    let reply;
    try { reply = await chatRoute(messages, offered, { mode: agent.mode || "chat", model: agent.model || "" }); }
    catch (e) { lattice.record("error", { agent: ctx.agent, runId: opts.runId, text: `model call failed: ${e.message}` }); throw e; }

    // reasoning models (<think>, reasoning_content, …): show their thinking, keep it out of the answer
    const { reasoning } = splitReasoning(reply);
    if (reasoning) lattice.record("reasoning", { agent: ctx.agent, runId: opts.runId, text: reasoning });

    if (!reply.tool_calls?.length) {
      // small models often WRITE a tool call instead of making it: a JSON call in the text is
      // salvaged into a real call; a call narrated in prose gets one nudge to actually make it
      const salvaged = inlineCall(reply.content, available);
      if (salvaged) {
        reply = { ...reply, content: "", tool_calls: [salvaged] };
        lattice.record("thought", { agent: ctx.agent, runId: opts.runId, text: `(tool call written as text, run as ${salvaged.function.name})` });
      } else {
        const named = narratedTools(reply.content, offered);
        if (named.length && !nudged && step < maxSteps - 1) {
          nudged = true;
          messages.push({ role: "assistant", content: String(reply.content) },
            { role: "user", content: nudgeText(named, offered) });
          lattice.record("thought", { agent: ctx.agent, runId: opts.runId, text: `(nudged: described ${named.join(", ")} without calling it)` });
          continue;
        }
      }
    }
    if (!reply.tool_calls?.length) {                         // final answer
      const answer = dropEcho(reply.content, userMessage) || String(reply.content ?? "");
      lattice.record("answer", { agent: ctx.agent, runId: opts.runId, text: answer });
      return answer;
    }
    const thought = typeof reply.content === "string" ? dropEcho(reply.content, userMessage) : "";
    if (thought) lattice.record("thought", { agent: ctx.agent, runId: opts.runId, text: thought });

    messages.push(reply);
    emit(opts.runId, "agent.message", { agent: ctx.agent, calls: reply.tool_calls.length });
    const paused = await runCalls(agent, reply.tool_calls, available, messages, ctx, { ...opts, maxSteps });
    if (paused) return paused;
  }
  try {
    messages.push({ role: "user", content: WRAP_UP });
    const last = await chatRoute(messages, [], { mode: agent.mode || "chat", model: agent.model || "" });
    splitReasoning(last);
    const words = !last?.tool_calls?.length && typeof last?.content === "string" ? dropEcho(last.content, userMessage) : "";
    if (words) {
      lattice.record("answer", { agent: ctx.agent, runId: opts.runId, text: words });
      return words;
    }
  } catch (e) { lattice.record("error", { agent: ctx.agent, runId: opts.runId, text: `wrap-up call failed: ${e.message}` }); }
  return "Reached max tool steps without a final answer.";
}

// CI 49940250757: after an apt-get install, three agents replied "It looks like you are trying to install
// several packages…", reading their own tool output as a person's message. Label the output as the
// agent's own call and keep only the head and tail of a long stdout/stderr (apt prints hundreds of lines).
const clip = (v, n = 1500) => typeof v === "string" && v.length > n * 2
  ? `${v.slice(0, n)}\n…[${v.length - n * 2} characters of output cut]…\n${v.slice(-n)}` : v;
export function toolContent(name, result) {
  let r = result;
  if (r && typeof r === "object" && !Array.isArray(r)) r = { ...r, ...(r.stdout !== undefined && { stdout: clip(r.stdout) }), ...(r.stderr !== undefined && { stderr: clip(r.stderr) }) };
  let body; try { body = JSON.stringify(r); } catch { body = String(r); }
  return `Output of your own ${name || "tool"} call (machine output, not a message from a person; report what it shows to your teammates):\n${body ?? "null"}`;
}

// Resume a thread paused by Auto Review. approve=false tells the agent the human said no,
// so it can adapt instead of the thread silently dying.
export async function resumeHeld(held, tools, approve) {
  const { agent, call, rest = [], messages, ctx } = held;
  const available = held.tools || tools;
  const name = call?.function?.name || "";
  const result = approve
    ? await execTool(available, name, parseArgs(call), ctx, ctx?.run?.runId)
    : { error: "rejected by human reviewer (Auto Review). Do not retry this call; choose a safer approach or explain." };
  messages.push({ role: "tool", tool_call_id: call?.id, content: toolContent(name, result) });
  const paused = await runCalls(agent, rest, available, messages, ctx, { runId: ctx?.run?.runId, maxSteps: held.maxSteps });
  if (paused) return paused;
  return runAgent(agent, "", available, { resume: messages, ctx, runId: ctx?.run?.runId, maxSteps: held.maxSteps || 8 });
}
