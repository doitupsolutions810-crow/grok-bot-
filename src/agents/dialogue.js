// Team dialogue: the agents' shared conversation channel + knowledge board.
//
//  - dialogue: every message one agent sends another (asks, answers, notes, eurekas),
//    queued per recipient. Each agent keeps a read cursor, so team.inbox returns only
//    what it has not seen yet (broadcasts included), in order.
//  - knowledge: "eureka" findings. The newest ones are injected into every agent's
//    system prompt, so what one agent learns, the whole team knows on its next turn.
//  - council: a real round-table. Each agent reads the thread so far, may use its own
//    tools and skills, and replies in plain English; lines starting "EUREKA:" become
//    knowledge entries.

import Database from "better-sqlite3";
import { dataPath } from "../paths.js";

const db = new Database(dataPath("dialogue.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS dialogue (
    id INTEGER PRIMARY KEY, ts TEXT, run_id TEXT, from_agent TEXT, to_agent TEXT, kind TEXT, text TEXT
  );
  CREATE TABLE IF NOT EXISTS knowledge (
    id INTEGER PRIMARY KEY, ts TEXT, agent TEXT, text TEXT, run_id TEXT
  );
  CREATE TABLE IF NOT EXISTS cursors (agent TEXT PRIMARY KEY, last_id INTEGER);
  CREATE INDEX IF NOT EXISTS dialogue_to ON dialogue(to_agent, id);
`);

import * as lattice from "./lattice.js";
export const KINDS = ["ask", "answer", "note", "eureka", "human"];
const MAX_TEXT = 4000;
const MAX_ROWS = 20_000;     // the channel is a rolling window, not an unbounded log

export const ENGLISH_STYLE =
  "When you talk to teammates or the user, write clear, complete sentences in proper English: " +
  "no shorthand, no fragments, no internal jargon without a short explanation. Say what you found, " +
  "how you know it (which tool or skill), and what should happen next. When you discover something " +
  "the whole team should remember, add a line that starts with \"EUREKA:\" and states it in one sentence.";

const clean = (s, max = MAX_TEXT) => String(s ?? "").replace(/\u0000/g, "").trim().slice(0, max);
const name = s => clean(s, 64).toLowerCase() || "unknown";

// "EUREKA: EUREKA: EUREKA: …" (CI 45864257264) is one EUREKA
export const destutter = s => String(s ?? "").replace(/\bEUREKA:(\s*EUREKA:)+/gi, "EUREKA:");

// Seen live (CI 49719329222): grok-scout's answer began "edge-critic: EUREKA: …", a line written as a
// teammate. A leading speaker label (a hyphenated agent id, or human/user/assistant/system) that is not
// the sender's own is dropped, so the message reads as the sender's own words.
export function dropSpeakerLabel(text, from = "") {
  const t = String(text ?? "");
  const m = /^\s*(?:\*\*)?([a-z][a-z0-9]*(?:-[a-z0-9]+)+|human|user|assistant|system)(?:\*\*)?\s*:\s+/i.exec(t);
  if (!m) return t;
  return t.slice(m[0].length);
}

export function post({ from, to = "*", kind = "note", text, runId = "" } = {}) {
  const body = clean(destutter(dropSpeakerLabel(text, from)));
  if (!body) throw new Error("text required");
  if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  const info = db.prepare("INSERT INTO dialogue (ts, run_id, from_agent, to_agent, kind, text) VALUES (datetime('now'),?,?,?,?,?)")
    .run(clean(runId, 128), name(from), to === "*" ? "*" : name(to), kind, body);
  const id = Number(info.lastInsertRowid);
  lattice.record("say", { agent: name(from), to: to === "*" ? "*" : name(to), runId, text: body, data: { kind } });
  if (id % 500 === 0) db.prepare("DELETE FROM dialogue WHERE id <= ?").run(id - MAX_ROWS);
  // every EUREKA: line in any message is also filed on the knowledge board
  for (const m of body.matchAll(/^\s*EUREKA:\s*(.+)$/gim)) addKnowledge(from, m[1], runId);
  if (kind === "eureka" && !/^\s*EUREKA:/im.test(body)) addKnowledge(from, body, runId);
  return id;
}

// Seen live on qwen2.5:3b: agents prefixed plans ("I will start by testing…"), invitations
// ("Let's brainstorm…") and even non-findings ("No recent discoveries…") with EUREKA:, and
// filed near-identical rewordings, flooding the board every prompt reads. A finding states
// something learned; intentions, requests, questions and "nothing found" are not findings.
const NOT_A_FINDING = [
  /^(i|we)\s*(will|'ll|am going to|are going to|plan to|shall)\b/i,
  /^(let'?s|let us|please|once|next,?|first,?|i propose|we propose|i suggest|we should (start|begin|also consider|consider))\b/i,
  /\b(no|nothing)\s+(new|recent|specific|notable)?\s*(discover(y|ies)|findings?|insights?)\b/i,
  // "No relevant edge cases have been recorded yet", "the board is empty": a status, not a finding
  /^(there\s+(are|is)\s+)?(no|nothing)\b[^.]{0,80}\b(recorded|found|yet|available|logged|so far)\b/i,
  /\b(knowledge board|board)\b[^.]{0,40}\b(is|was)\s+(currently\s+)?empty\b/i,
  /^the team (has|have)\s+(agreed|decided|aligned|discussed|identified (a|the) (clear )?(path|plan|way|approach))\b/i,
  // CI 46029869866/46034445149: "Writing a test plan will help us…", "By observing the outcomes, we can…":
  // a benefit expected from something not yet done is a plan, not a finding
  /^(by\s+)?[a-z]+ing\b[^.]{0,160}\b(will|would|can|could|should|may|might)\s+(help|allow|enable|let|give|provide|ensure)\s+(us|the team|you|them)\b/i,
  /^by\s+[a-z]+ing\b[^.]{0,160}\b(we|the team|you)\s+(can|could|will|would|may|might)\b/i,
  // CI 45859213347: "Additionally, we should explore…", "To verify X, we should use…", "I believe we should…"
  /^(additionally|also|furthermore|moreover|in addition|to [^,.]{1,100}),?\s+(we|i|the team)\s+(should|could|can|will|need to|must|might)\b/i,
  /^i\s+(believe|think|feel|suggest that)\s+(we|the team)\s+(should|could|need to|must)\b/i,
  /^i\s+(agree|concur)\s+with\b/i,   // the meeting's status, not a finding
  // "We should also explore the edge case where…": a proposal, not something found
  /^(we|the team|you)\s+(should|could|might|must|need to)\s+(also\s+)?(explore|test|look|investigate|try|check|consider|examine|run|start|focus|prioriti[sz]e|remember|verify|ensure|document|write|create|use|add|include|review|confirm)\b/i,
];
// CI 49710644718: "Ensuring users can create agents … is crucial", "X is a powerful tool for …":
// a judgement of value or importance, not something the agent learned
NOT_A_FINDING.push(
  /^(ensuring|making sure|having|testing|being able to|allowing|giving)\b[^.]{0,200}\b(is|are)\s+(crucial|essential|important|key|vital|critical|foundational|fundamental|necessary)\b/i,
  /\b(is|are)\s+(a|an)\s+(very\s+|really\s+)?(powerful|great|useful|valuable|excellent|ideal|good)\s+(tool|starting point|resource|approach|way|feature)\b/i,
);
// CI 49715915986: "It seems we don't have…" (a guess), "It's important to ensure…" (a judgement),
// "Running the commands … will ensure that our system is robust" (an expected result, not a seen one)
NOT_A_FINDING.push(
  /^it('?s|\s+is)\s+(important|crucial|essential|critical|necessary|vital|key|worth)\b/i,
  /^it\s+(seems|appears|looks|might|may|could)\b/i,
  /^(by\s+)?[a-z]+ing\b[^.]{0,200}\b(will|would)\s+(ensure|confirm|show|reveal|prove|verify|guarantee)\b/i,
);
// CI 49719329222: "A common edge case in testing systems is…" is textbook knowledge, not a discovery here
NOT_A_FINDING.push(/^(a|one|another)\s+(common|typical|classic|frequent|well-known|often overlooked|standard)\b/i);

// CI 49728824492: "X will not only validate our resilience…", "Simulating failures will provide us with
// valuable insights…", "Installing Python is a robust solution", "Testing A and B are both critical
// areas", "The environment is ready for testing", "The team has identified the need to…", "We should
// also leverage…", "The next edge case to test should be…": predictions, opinions, statuses and plans
NOT_A_FINDING.push(
  /\b(will|would)\s+(not only\s+)?(help|allow|enable|provide|give|offer|validate|ensure|improve|strengthen|lay|foster|optimi[sz]e|serve as)\b/i,
  /\b(is|are)\s+(both\s+)?(a\s+|an\s+)?(very\s+)?(viable|robust|good|reasonable|sound|solid|practical|effective|critical|essential|important|key|vital|great)\s+(solution|option|approach|fix|way|areas?|edge cases?|aspects?|parts?|step|foundation)s?\b/i,
  /^the\s+(environment|system|node|setup|stack|team)\s+is\s+(now\s+)?(ready|set up|prepared|in place)\b/i,
  /^the team (has|have)\s+(identified|recogni[sz]ed|acknowledged|noted|understood)\s+(the\s+)?(need|importance|value)\b/i,
  /^(we|the team|you)\s+(should|could|might|must|need to|ought to)\b/i,
  /^the next\b[^.]{0,80}\b(should|could|must|will|ought to)\b/i,
);

// CI 49934690518: "I have started writing a script…", "I have modified the script … and will now run it"
// (progress reports), "The team has established a clear path forward" (a status), "By adding tests …, we
// ensure…" (a claimed outcome), "X is a crucial step in ensuring…" (a judgement)
NOT_A_FINDING.push(
  /^(i|we)\s+(have|'ve)\s+(just\s+)?(started|begun|begin|modified|updated|written|created|added|drafted|prepared|set up|been)\b/i,
  /\band\s+(i|we)\s+will\s+(now\s+)?(run|test|execute|proceed|continue|check)\b/i,
  /\b(clear|solid|good)\s+(path|plan|way)\s+forward\b/i,
  /^by\s+[a-z]+ing\b.{0,200}?\b(we|the team|you)\s+(ensure|guarantee|make sure|confirm|verify)\b/i,
  /\b(is|are)\s+(a|an)\s+(crucial|essential|important|key|vital|critical|necessary|big|first|good|great)\s+step\b/i,
);

// CI 49940250757: "…might be a good candidate for testing" (a hedge), "The team.knowledge tool did not
// return any relevant edge cases…" (an empty search, not a finding), "Given this, let's consider…" (a plan)
NOT_A_FINDING.push(
  /\b(might|may|could|would)\s+be\s+(a|an)\s+(good|great|strong|ideal|likely|possible|promising)\s+(candidate|choice|option|place|area|target|starting point)\b/i,
  /\b(tool|search|query|lookup)\s+did\s+not\s+return\s+(any|anything)\b/i,
  /^(given|based on)\s+(this|that|these|the above)\b/i,
  /^it\s+looks\s+like\s+you\s+(are|were)\b/i,
);

// CI 50053450904: "The terminal on the node will be crucial for running and debugging scripts…" (a forecast judgement)
NOT_A_FINDING.push(/\b(will|would|should)\s+be\s+(crucial|essential|key|vital|critical|important|helpful|useful|invaluable|beneficial|instrumental)\b/i);

// CI 50171427357: "…executing it successfully confirms that the user can create agents…", "verified that the
// agent creation process is accessible and user-friendly", "I can immediately see the agent creation form…"
// (the stack has no such form). Verdicts on the owner's mission and screens nobody opened are not findings.
NOT_A_FINDING.push(/\b(confirms?|proves?|verif(y|ies|ied)|demonstrates?)\s+that\s+(the\s+)?(user|users|we|our|agents?|system|everything|it)\b.{0,120}?\b(can|works?|functions?|is\s+(accessible|working|functional|available))\b/i);
NOT_A_FINDING.push(/\b(user-friendly|works?\s+as\s+intended|functionalit(y|ies)\s+work)\b/i);
NOT_A_FINDING.push(/\bI\s+(can\s+)?(immediately\s+|clearly\s+)?(see|noticed?|observed?)\s+(the\s+|a\s+|an\s+)?.{0,50}?\b(form|button|page|screen|dialog|window|menu|ui)\b/i);
// CI 50177075421: "The `test-coverage-sweep` playbook is crucial for…", "…playbook is designed to find…",
// "The playbook `test-coverage-sweep` is not found on the node." (it was never loaded with skill.load)
NOT_A_FINDING.push(/\b(playbook|skill)\b.{0,60}?\b(is\s+designed\s+to|is\s+(crucial|essential|key|vital)\s+for|(is|was)\s+not\s+found\s+on\s+the\s+node)\b/i);

// CI 50193646977: "The team knowledge board does not contain any entries related to edge cases…",
// "Automating the setup of Docker containers … will be a key next step."
NOT_A_FINDING.push(/\b(knowledge\s+)?board\b.{0,40}?\b(does\s+not|doesn't)\s+(contain|have|hold|show|list)\b/i);
NOT_A_FINDING.push(/\b(will|would)\s+be\s+(a|the|our)\s+(key|next|logical|natural|important|critical|good)\s+(next\s+)?step\b/i);

// CI 50197258548: "…are both possible and successful with the MCP agent commands", "The environment setup
// already includes the capability to…", "By uniquely naming agents … we can thoroughly test…"
NOT_A_FINDING.push(/\b(are|is)\s+(both\s+)?possible\s+and\s+successful\b|\balready\s+includes\s+the\s+capabilit(y|ies)\b|\bMCP\s+agent\s+commands?\b/i);
NOT_A_FINDING.push(/\bwe\s+can\s+(thoroughly\s+|effectively\s+|fully\s+)?(test|validate|verify|ensure)\b/i);

// CI 50215078481: "The team.knowledge tool did not find any relevant entries, suggesting…",
// "Establishing a routine of reviewing and proposing improvements is a proactive strategy to ensure…"
NOT_A_FINDING.push(/\b(team\.knowledge|knowledge\s+(tool|search|board)|search)\b.{0,30}?\b(did\s+not|didn't|could\s+not|couldn't)\s+(find|return|surface)\b/i);
NOT_A_FINDING.push(/\bis\s+an?\s+(proactive|effective|sound|smart|good|solid|valuable)\s+(strategy|approach|practice|way)\b/i);

// CI 50242579492: "Finally, I will propose a plan to integrate a new feature…" and
// "The team has established a clear mission to continue robust testing…" reached the board.
NOT_A_FINDING.push(/\bI\s+will\s+(now\s+)?(propose|suggest|plan|draft|outline)\b|\b(team|we)\s+(has|have)\s+(established|set|agreed\s+on|defined)\s+(a\s+)?(clear\s+)?(mission|goal|plan|direction)\b/i);

// CI 50237955848 (after the GROUNDING prompt): echoes of it and rankings filed as eurekas —
// "The HTTP API endpoints under /api are the primary entry points…", "Name the service you will test…",
// "The most critical edge case to test next … could be related to…", "…is indeed a critical area for…"
NOT_A_FINDING.push(/\bprimary\s+(entry\s+points?|http\s+api|endpoints?)\b|^\s*Name\s+the\s+(service|tool|endpoint)\b/i);
NOT_A_FINDING.push(/\bmost\s+(critical|important|pressing)\s+(edge\s+case|area|test|thing)\b|\b(is|are)\s+(indeed\s+)?an?\s+(critical|key|important|crucial)\s+(area|focus|target)\b/i);

// CI 50167157711: "A good starting point would be to create a simple test plan…" (advice, not a finding)
NOT_A_FINDING.push(/\b(a\s+)?(good|great|solid|sensible|natural|logical|reasonable)\s+(starting\s+point|first\s+step|place\s+to\s+(start|begin))\s+(would|could|might|will|is)\b/i);

// CI 50135765536: "The team knowledge board currently shows no entries." (status) and "The writable areas
// for your own harness include `src`, `skills`…" (the agent's own rules read back, not a discovery)
NOT_A_FINDING.push(
  /\b(knowledge\s+)?board\b.{0,40}\b(shows?|has|contains?|lists?|holds?)\s+(no|zero)\s+(entries|findings|items|eurekas|insights)\b/i,
  /\b(knowledge\s+)?board\s+(is|was|remains)\s+(currently\s+|still\s+)?empty\b/i,
  /^the\s+(writable|allowed|permitted)\s+(areas|directories|dirs|paths|folders|files)\b/i,
  /\bfor\s+your\s+own\s+harness\b/i,
);

// CI 50067115594: the only line on the board was "Based on the current state of our knowledge, there are
// no existing edge cases recorded in the team knowledge board." (the board is empty: a status, not a
// finding), and "The available commands in the harness do not include a direct command for creating
// agents." (a guess about the tool list, made without calling anything)
NOT_A_FINDING.push(
  /\bthere\s+(are|is)\s+(no|not\s+any|currently\s+no)\s+(existing\s+|known\s+|new\s+)?[\w\s-]{0,40}?\b(recorded|documented|listed|logged|on\s+the\s+(team\s+)?(knowledge\s+)?board)\b/i,
  /^based\s+on\s+(the\s+)?(current|our|my|available|existing|what\s+we)\b/i,
  /\b(do(es)?\s+not|don't|doesn't)\s+(include|have|provide|offer|contain)\s+(a|any)\s+(direct\s+|specific\s+|dedicated\s+)?(command|tool|function|way|option)\b/i,
);

// CI 50060230091: "The \"test-coverage-sweep\" playbook can be used to identify…" / "…can not only identify…"
// (what a tool is for, read off its description), "By creating a new test suite…, we can systematically
// improve…" (a promise), "The first concrete improvement we should test or build now is…" (a plan)
NOT_A_FINDING.push(
  /\bcan\s+(be\s+used\s+to|not\s+only|help(\s+us)?\s+(to\s+)?[a-z]+)\b/i,
  /^(the\s+)?["'`\u201c]?[a-z0-9][\w.-]*["'`\u201d]?\s+(playbook|skill|tool|function)\s+(can|could|will|would|allows?|lets?|enables?)\b/i,
  /^by\s+[a-z]+ing\b.{0,200}?\b(we|you|the team)\s+(can|could|will|would|may|might)\b/i,
  /\bwe\s+(should|need\s+to|must|ought\s+to)\b/i,
);

// CI 50142291753 (round 49 run): the board kept "The 'incident-triage' playbook seems particularly relevant
// for our edge case testing…" (an opinion read off a skill description), and the session highlights led
// with "Ensuring that each agent has its own isolated environment will not only aid…", "Creating a tool…
// will streamline our process and ensure consistency…" (forecasts) and "It's also important to test with…"
// (advice). None of them reports something an agent observed.
NOT_A_FINDING.push(
  /\b(seems?|appears?|looks?|sounds?)\s+(to\s+be\s+)?(particularly\s+|especially\s+|very\s+|quite\s+|highly\s+|most\s+)?(relevant|promising|useful|helpful|suitable|appropriate|applicable|ideal|like\s+a\s+good)\b/i,
  /\bwill\s+not\s+only\b/i,
  /\bwill\s+(streamline|aid|expedite|facilitate|support|boost|enhance|increase|reduce|simplify|speed\s+up|make\s+(it|our|the))\b/i,
  /^(it'?s|it\s+is)\s+(also\s+)?(important|essential|crucial|vital|critical|necessary|worth|wise|a\s+good\s+idea|key)\b/i,
  /\baligns?\s+(well\s+)?with\s+our\s+(goal|mission|objective|aim)\b/i,
);

// CI 50148366178 (round 50 run): the board kept edge-critic's "Testing a race condition scenario is indeed
// a good approach to ensure…" (an opinion), and the session spoke "The system is functioning as intended
// for agent creation and naming." (a verdict with nothing checked in it), "The user sandbox environment is
// the right place to start…", "I agree that automating… is crucial…" and "It seems our internal MCP
// server is down" (a guess; no mcp call had failed).
NOT_A_FINDING.push(
  /\b(is|are|was|seems?)\s+(indeed\s+|definitely\s+|clearly\s+|probably\s+)?(a|an|the)\s+(very\s+)?(good|great|right|best|ideal|sensible|logical|natural|excellent|perfect)\s+(approach|place|starting\s+point|idea|way|choice|candidate|first\s+step|next\s+step|direction)\b/i,
  /\b(is|are)\s+(functioning|working|operating|performing|behaving)\s+(as\s+(intended|expected|designed)|correctly|properly|fine|well)\b/i,
  /^(i|we)\s+(agree|concur|think|believe|feel)\b/i,
  /^(it\s+)?(seems|appears|looks\s+like)\s+(that\s+)?(our|the|this|there)\b/i,
);

// CI 50154497102 (round 51 run): the session highlights were "We can use node.exec to run commands on
// the agents' nodes…", "We can also use harness.propose to…" (what a tool is for), "The playbook…
// suggests a robust approach…", "The playbook is ready to be loaded and executed." (a status), "Each agent
// has its own isolated node, which is perfect for…" (the mission read back) and "I understand the need
// to…". The one real lesson that run ("the kernel is 7.0.0-1018-aws and 47% of /workspace is used") stays.
NOT_A_FINDING.push(
  /^(we|you|i|they|agents?|the\s+team)\s+(can|could|may|might)\s+(also\s+|then\s+|now\s+)?(use|spawn|run|leverage|call|write|try|test|create|propose|load|execute|start|automate)\b/i,
  /\bsuggests?\s+(a|an)\s+(robust|good|solid|systematic|comprehensive|structured|thorough|clear)\s+(approach|way|method|plan|process)\b/i,
  /\bis\s+(now\s+)?ready\s+to\s+be\s+(loaded|executed|run|used|called|tested|applied)\b/i,
  /\bwhich\s+(is|makes\s+it)\s+(perfect|ideal|great|well[- ]suited|useful|handy)\s+for\b/i,
  /^(i|we)\s+(understand|see|recogni[sz]e|acknowledge|appreciate|note)\s+(the\s+|that\b|how\b|why\b)/i,
  // CI 50160417872 (round 52 run): "A real MCP server URL will be needed to reach the tools…" (a need, after
  // the agent invented mcp.example.com) and "Testing a file upload with a very long file name… can reveal
  // issues with directory traversal" (what a test might show, before anyone ran it)
  /\bwill\s+be\s+(needed|required|necessary)\b/i,
  /\b(can|could|may|might)\s+(also\s+)?(reveal|expose|uncover|surface|highlight|lead\s+to|help\s+(us\s+)?(identify|find|catch))\b/i,
);

// CI 49719329222: edge-critic filed "The `node.exec` command is not available…" without ever calling it
// (the Lattice shows only a nudge). A claim that a tool is missing stands only if that agent's own call
// to it recently failed.
const MISSING = /\b(not available|unavailable|not accessible|not installed|not supported|does not exist|doesn't exist|is missing|cannot be (used|found|called))\b/i;
export function untriedToolClaim(text, agent, recentEvents = null) {
  const t = String(text ?? "");
  if (!MISSING.test(t)) return false;
  const tools = [...t.matchAll(/`?\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+)\b`?/gi)].map(m => m[1].toLowerCase());
  if (!tools.length) return false;
  let evs = recentEvents;
  if (!evs) { try { evs = lattice.events({ agent: name(agent), kind: "tool_call,tool_result", limit: 300 }); } catch { evs = []; } }
  const tried = evs.filter(e => e.agent === name(agent)).map(e => `${e.text} ${e.data?.tool || ""}`.toLowerCase());
  return !tools.some(tool => tried.some(x => x.includes(tool)));
}

// CI 50590446129: grok-scout filed "The /agents endpoint does not currently allow users to create and name their
// own agents." with no call to /agents behind it (POST /agents exists). A claim that a route does not allow or
// support something needs a tool call of the agent's own that named that route.
const ROUTE_DENIAL = /\b(does not|doesn'?t|do not|cannot|can'?t|is not able to|isn'?t able to)\s+(currently\s+)?(allow|support|accept|let|handle|permit|enable)\b/i;
export function untriedRouteClaim(text, agent, recentEvents = null) {
  const t = String(text ?? "");
  if (!ROUTE_DENIAL.test(t)) return false;
  const routes = [...t.matchAll(/(?:^|[\s`'"(])(\/[a-z][\w\/:.-]*)/gi)].map(m => m[1].toLowerCase().replace(/^\/api(?=\/)/, "").replace(/[.:]+$/, ""));
  if (!routes.length) return false;
  let evs = recentEvents;
  if (!evs) { try { evs = lattice.events({ agent: name(agent), kind: "tool_call,tool_result", limit: 300 }); } catch { evs = []; } }
  const tried = evs.filter(e => e.agent === name(agent)).map(e => `${e.text} ${JSON.stringify(e.data || {})}`.toLowerCase());
  return !routes.some(r => tried.some(x => x.includes(r)));
}

// CI 50135765536: grok-main filed "The system successfully created an agent." when its only tool call was
// an invented mcp.filesystem.append_file. A claim that something was done needs a tool call of the agent's
// own that worked; without one it is a story, not a finding.
// CI 50167157711: "The draft test plan … has been shared with the team." / "I've drafted the agenda for our
// meeting…" were filed as eurekas; no draft exists anywhere but in the turn that claims it.
const DONE = /\b((successfully|i\s+have|i've|we\s+have|we've)\s+(created|added|installed|ran|run|executed|deployed|written|wrote|updated|built|fixed|patched|started|launched|drafted|prepared|shared|sent|posted|completed|finished|tested|verified|confirmed)|(has|have)\s+been\s+(created|drafted|prepared|shared|sent|posted|written|built|deployed|completed|finished|tested|verified|confirmed|fixed|patched))\b/i;
export function unbackedSuccess(text, agent, recentEvents = null) {
  if (!DONE.test(String(text ?? ""))) return false;
  let evs = recentEvents;
  if (!evs) { try { evs = lattice.events({ agent: name(agent), kind: "tool_result", limit: 300 }); } catch { evs = []; } }
  return !evs.some(e => e.agent === name(agent) && e.kind === "tool_result" && e.data?.ok !== false &&
    !/:\s*error:/i.test(e.text || "") && ACTS.test(String(e.data?.tool || String(e.text || "").split(":")[0])));
}
// CI 50148366178: grok-main said "I have run commands in the user's sandbox container…" when its calls were
// mind.think, mcp.remote and team.knowledge. Thinking, reading the board or listing skills does nothing in
// the system, so only a tool that acts can back a claim that something was run, built or created.
const ACTS = /^(terminal|node\.(exec|service|mcp)|harness\.propose|web\.|github\.|browser|mcp\.|env\.record|rag\.|files?\.|image|task\.|team\.spawn|agent\.)/i;
// A message that claims work its author never did is still posted (it's their turn), but the Lattice notes
// it, so a reader following the agent sees the claim was not backed by any call.
export function flagUnbacked(text, agent, runId = "") {
  if (!unbackedSuccess(text, agent)) return false;
  try { lattice.record("thought", { agent: name(agent), runId, text: "(unverified: this message claims work, but no tool call of this agent that acts has succeeded)" }); } catch { /* lattice optional */ }
  return true;
}

// A eureka that only says back the owner's mission ("Every agent and spawned agent has its own node…")
// teaches nothing: most of its content words come straight from the mission text.
const STOP = new Set("that this with have from they their there them then than will would could should what when which while into onto your ours also only just very more most such each every been being were does".split(" "));
const content = s => (String(s).toLowerCase().match(/[a-z]{4,}/g) || []).filter(w => !STOP.has(w));
export function echoesMission(t, missionText) {
  const w = content(t), M = new Set(content(missionText));
  if (w.length < 5 || !M.size) return false;
  return w.filter(x => M.has(x)).length / w.length >= 0.8;
}

// CI 50197258548: three agents filed "Users can create agents … using the MCP agent commands." after
// telling each other to run `mcp.agent.create --name test_agent`, a command that exists nowhere. A finding
// that names a tool in one of the system's namespaces must name a real one.
const NS = /\b(mcp|node|team|skill|harness|mind|web|github|env|rag|task|memory|voice)\.[a-z_]+(?:\.[a-z_]+)*\b/gi;
const REAL = /^(node\.(exec|service|info|mcp|js)|team\.(say|inbox|knowledge|ask|spawn)|skill\.(list|load)|harness\.(list|read|propose)|mind\.(think|journal|goals)|web\.(search|fetch|scrape)|github\.(search|read)|mcp\.(remote|filesystem(\.[a-z_]+)?|git(\.[a-z_]+)?)|env\.(record|state)|(rag|task|memory|voice)\.[a-z_]+)$/i;
const FILE_EXT = /\.(js|mjs|cjs|ts|json|md|py|sh|ya?ml|txt|log|csv)$/i;
export function inventedTools(t) {
  return [...new Set((String(t || "").match(NS) || []).filter(n => !FILE_EXT.test(n) && !REAL.test(n)))];
}
export function isFinding(t) {
  const s = String(t || "").trim();
  if (s.length < 20 || /\?\s*$/.test(s)) return false;
  if (inventedTools(s).length) return false;
  return !NOT_A_FINDING.some(re => re.test(s));
}
const words = s => new Set(String(s).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
// the claim itself: the words before the first comma, bracket, colon or dash
export function claim(s) {
  const head = String(s).replace(/^\s*EUREKA:\s*/i, "").split(/[,(;:\u2014]|\s-\s/)[0];
  const w = String(head).toLowerCase().match(/[a-z0-9]+/g) || [];
  return w.length >= 6 ? w.join(" ") : "";
}
export function similar(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  // the larger of overlap-over-union and overlap-over-the-shorter: a finding padded with a
  // parenthetical ("its own node (its own Linux machine with …)") is still the same finding
  const jac = n / (A.size + B.size - n);
  const small = Math.min(A.size, B.size);
  return small >= 6 ? Math.max(jac, n / small) : jac;
}

// The finding itself: leading sentences up to the first plan, question or status line, without a
// trailing "(grok-engineer)" credit the model invented. Seen live: whole paragraphs with
// "Let's start by…" and a second EUREKA line landed on the board as one finding.
export function findingOnly(text) {
  const t = destutter(text).replace(/^\s*EUREKA:\s*/i, "").split(/\s*\bEUREKA:\s*/i)[0];
  const sentences = t.trim().split(/(?<=[.!?])\s+/);      // "2.5.1" and "e.g." stay inside a sentence
  const kept = [];
  for (const raw of sentences) {
    const sent = raw.replace(/\s*\((?:[a-z0-9-]+|grok[^)]*)\)\s*$/i, "").trim();
    if (!sent || /^\([^)]{1,40}\)$/.test(sent)) continue;   // a bare "(grok-engineer)" credit
    if (!isFinding(sent)) break;          // first plan/question/status sentence ends the finding
    kept.push(sent);
  }
  return kept.join(" ").trim();
}

export function addKnowledge(agent, text, runId = "") {
  const t = clean(findingOnly(text), 1000);
  if (!t || !isFinding(t)) return null;
  let m = ""; try { m = lattice.mission?.() || ""; } catch { /* no mission file: nothing to echo */ }
  if (echoesMission(t, m)) return null;
  if (untriedToolClaim(t, agent)) return null;
  if (unbackedSuccess(t, agent)) return null;
  if (untriedRouteClaim(t, agent)) return null;
  // the same insight twice is one insight, and so is the same insight reworded
  if (db.prepare("SELECT 1 FROM knowledge WHERE lower(text)=lower(?)").get(t)) return null;
  const recent = db.prepare("SELECT text FROM knowledge ORDER BY id DESC LIMIT 60").all();
  const c = claim(t);
  if (recent.some(r => similar(r.text, t) >= 0.75 || (c && claim(r.text) === c))) return null;   // same claim, padded differently
  const info = db.prepare("INSERT INTO knowledge (ts, agent, text, run_id) VALUES (datetime('now'),?,?,?)").run(name(agent), t, clean(runId, 128));
  lattice.record("eureka", { agent: name(agent), runId, text: t });
  return Number(info.lastInsertRowid);
}

// Unread messages for an agent (addressed to it, or broadcast by someone else), oldest first.
export function inbox(agent, { limit = 20 } = {}) {
  const me = name(agent);
  const last = db.prepare("SELECT last_id FROM cursors WHERE agent=?").get(me)?.last_id || 0;
  const rows = db.prepare(`SELECT id, ts, from_agent AS "from", to_agent AS "to", kind, text FROM dialogue
    WHERE id > ? AND (to_agent = ? OR (to_agent = '*' AND from_agent != ?)) ORDER BY id LIMIT ?`)
    .all(last, me, me, Math.min(Math.max(1, Number(limit) || 20), 100));
  if (rows.length) db.prepare("INSERT INTO cursors (agent, last_id) VALUES (?,?) ON CONFLICT(agent) DO UPDATE SET last_id=excluded.last_id")
    .run(me, rows.at(-1).id);
  return rows;
}

export function feed({ runId, limit = 50, kind } = {}) {
  const where = [], args = [];
  if (runId) { where.push("run_id = ?"); args.push(String(runId)); }
  if (kind && KINDS.includes(kind)) { where.push("kind = ?"); args.push(kind); }
  const rows = db.prepare(`SELECT id, ts, run_id AS runId, from_agent AS "from", to_agent AS "to", kind, text FROM dialogue
    ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`)
    .all(...args, Math.min(Math.max(1, Number(limit) || 50), 500));
  return rows.reverse();
}

export function knowledge({ q, limit = 20 } = {}) {
  const n = Math.min(Math.max(1, Number(limit) || 20), 200);
  const rows = q
    ? db.prepare("SELECT id, ts, agent, text FROM knowledge WHERE text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?")
        .all(`%${String(q).replace(/[\\%_]/g, c => "\\" + c)}%`, n)
    : db.prepare("SELECT id, ts, agent, text FROM knowledge ORDER BY id DESC LIMIT ?").all(n);
  return rows;
}

// What gets appended to every agent's system prompt.
export function teamContext(n = 5) {
  const k = knowledge({ limit: n });
  const lines = [ENGLISH_STYLE];
  if (k.length) lines.push("Team knowledge (discoveries your teammates made):\n" + k.map(e => `- ${e.text} (${e.agent})`).join("\n"));
  return lines.join("\n\n");
}

// ---------- tools ----------
export function dialogueTools() {
  return [
    {
      name: "team.say",
      description: "Send a message to the team channel: to one teammate by id, or to everyone ('*'). Use kind 'eureka' for a discovery the whole team should remember.",
      parameters: { type: "object", properties: {
        text: { type: "string" }, to: { type: "string", description: "teammate id or * (default)" },
        kind: { type: "string", enum: ["note", "ask", "answer", "eureka"] } }, required: ["text"] },
      async run({ text, to = "*", kind = "note" } = {}, ctx) {
        if (kind === "human") kind = "note";
        try { const id = post({ from: ctx?.agent || "agent", to, kind, text, runId: ctx?.run?.runId }); flagUnbacked(text, ctx?.agent || "agent", ctx?.run?.runId); return { ok: true, id }; }
        catch (e) { return { error: e.message }; }
      }
    },
    {
      name: "team.inbox",
      description: "Read the messages teammates sent you (and team broadcasts) that you have not read yet, oldest first.",
      parameters: { type: "object", properties: { limit: { type: "number" } } },
      async run({ limit } = {}, ctx) { return { messages: inbox(ctx?.agent || "agent", { limit }) }; }
    },
    {
      name: "team.knowledge",
      description: "Search the team knowledge board: discoveries (eurekas) any teammate recorded.",
      parameters: { type: "object", properties: { q: { type: "string" } } },
      async run({ q } = {}) { return { entries: knowledge({ q, limit: 20 }) }; }
    }
  ];
}

// A small model sometimes keeps writing the meeting after its own turn: invented lines for
// "human:" or a teammate, even for itself. Keep only what it said before the first speaker label.
export function ownTurn(text, roster = []) {
  const t = String(text ?? "");
  const names = ["human", "user", "assistant", "system", ...roster.flatMap(a => [a?.id, a?.name])]
    .filter(Boolean).map(n => String(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`^\\s*(?:\\*\\*)?(?:${names.join("|")})(?:\\*\\*)?\\s*:`, "im");
  // CI 50053450904: grok-engineer wrote "…using the terminal on the node. edge-critic: I have executed the
  // commands…", a teammate's turn forged after a sentence end on the same line
  const mid = new RegExp(`(?<=[.!?])\\s+(?:\\*\\*)?(?:${names.join("|")})(?:\\*\\*)?\\s*:\\s`, "i");
  const cuts = [re.exec(t)?.index, mid.exec(t)?.index].filter(i => i !== undefined);
  if (!cuts.length) return t.trim();
  return t.slice(0, Math.min(...cuts)).trim();
}

// Seen live (CI 49715915986): grok-main wrote "Grok Main, I think testing file upload limits is…",
// addressing itself. Drop a vocative of the speaker's own name or id at the start of a sentence.
export function dropSelfAddress(text, agent = {}) {
  const names = [agent?.name, agent?.id].filter(Boolean).map(n => String(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!names.length) return String(text ?? "");
  const alt = names.map(n => n.replace(/[-\s]+/g, "[-\\s]+")).join("|");
  const re = new RegExp(`(^|[.!?]\\s+)(?:${alt}),\\s+([a-z])`, "gi");
  // CI 49934690518: grok-main ended with "What do you think, Grok Main?" — a trailing vocative too
  const tail = new RegExp(`,\\s*(?:${alt})\\s*([?.!])`, "gi");
  return String(text ?? "").replace(re, (_m, lead, c) => lead + c.toUpperCase()).replace(tail, "$1");
}

// CI 50193646977 / 50219388126: the council kept proposing textbook targets this stack does not have
// (logins with expired or locked accounts; logs of mysql, redis and nginx). Name what really exists.
export const GROUNDING =
  "Ground every proposal in what this system really has. Its HTTP API (under /api, token-gated) serves " +
  "/chat, /chat/stream, /agents, /bots, /council, /dialogue, /knowledge, /skills, /tools, /tools/:name/invoke, " +
  "/tasks, /runs, /approvals, /harness/proposals, /research/envs, /rag/ingest, /rag/search, /nodes and /lattice/*; " +
  "/mcp is the MCP endpoint. Call self.api to test those routes yourself (it adds the token; web.fetch cannot). It has no user logins, accounts, passwords or databases, and it runs no mysql, " +
  "redis or nginx. Your node runs only the services you started with node.service; call node.service list " +
  "before naming one. Name only tools you were given, and prefer a test you can run this turn. " +
  "\"Edge case\" means an unusual input or failure in AVRONE Agent Network itself, never the Microsoft Edge browser or " +
  "another product a web search happens to return.";

// CI 50355690339: web.search "edge cases" returned Microsoft Edge pages and the council adopted "the
// Microsoft Edge download and installation page" as its test target. Such a turn is off topic.
export function offTopic(text) {
  return /\b(Microsoft\s+Edge|Edge\s+(browser|download|installer|installation))\b/i.test(String(text ?? ""));
}
// Same run, session highlights: "My next step will be to review the search results and propose a test…",
// "After reviewing the available tools, I'll propose new or changed files…", "let's build on this by proposing…".
NOT_A_FINDING.push(/\b(my next step (will be|is) to|after reviewing\b.{0,120}?\bI('ll| will)|let's build on (this|that)|I('ll| will)( then)? (review|look (at|into|over)|go through|check) (the|these|those|our|my)\b)/i);
// CI 50382444548 board: "…focusing on the /tools endpoint is indeed a robust choice…", "Given the lack of user
// logins, accounts, and databases, testing … might not be the most straightforward approach", "…but it does have a
// robust /tools endpoint", "I will reach out to the team administrator to configure the MCP server".
NOT_A_FINDING.push(/\b(is|are|would be|seems?|remains?)( indeed| also| still)? (a |an )?(robust|good|solid|sound|smart|wise|reasonable|logical|natural|valuable|straightforward|great|ideal|strong) (choice|option|approach|candidate|place to start|starting point|target|test|idea|direction)\b/i);
NOT_A_FINDING.push(/\b(might|may|would|will)( not|n't) be the (most|best|ideal|right)\b/i);
NOT_A_FINDING.push(/\b(lack|lacks|absence|without|no) (of )?(any )?(user )?logins?,? (or |and )?(user )?accounts?\b/i);
NOT_A_FINDING.push(/\b(reach out to|contact|ask|email|notify) (the |our |a )?(team |system |site )?(admin|administrator|owner|operator|support)s?\b.{0,80}?\b(configure|set ?up|enable|grant|give|add)\b/i);
NOT_A_FINDING.push(/\b(offers|provides|has) (a )?(wealth|range|variety|lot) of\b/i);
// CI 50585799095 board: "The edge case should be related to the HTTP API itself, as it is the core of the
// system.", "The first concrete next step is to use web.search to find a real MCP server…", "…is a key next step."
NOT_A_FINDING.push(/\b(is|are)\s+(indeed|truly|really|certainly|definitely)\s+(crucial|essential|important|key|vital|critical|the key)\b/i);
NOT_A_FINDING.push(/\b(is|are) the key to\b/i);
NOT_A_FINDING.push(/\b(should|must|needs? to|ought to) (be )?(related to|focus(ed)? on|centered on|about)\b/i);
NOT_A_FINDING.push(/\b(use |run |do )?(a )?web\.?search\b.{0,80}?\b(find|locate|discover|get)\b.{0,40}?\bMCP\b/i);
NOT_A_FINDING.push(/\b(is|are|would be|will be) (a |the )?(key|first|concrete|logical|natural|important|critical|essential) (next )?step\b/i);
NOT_A_FINDING.push(/\b(Microsoft\s+Edge|Edge\s+(browser|download|installer|installation))\b/i);

// Same run: grok-scout's whole turn was "edge-critic: Great approach! grok-main: I agree with the plan."
// A turn that only agrees or praises adds nothing to a round-table.
export function emptyAgreement(text) {
  const t = String(text ?? "").replace(/\b[\w-]+:\s*/g, " ").replace(/[^A-Za-z' ]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 25) return false;
  const rest = t.replace(/\b(great|good|nice|excellent|solid|sound|approach|plan|idea|point|proposal|suggestion|i|we|agree|agreed|with|the|this|that|your|you|on|it|sounds|is|a|totally|fully|completely|absolutely|yes|thanks|thank|let's|lets|go|proceed|do|makes|sense|well|said|me|too)\b/gi, "").trim();
  return rest === "";
}


// ---------- council: a real round-table between named agents ----------
export async function council({ topic, agents, rounds = 1, runAgent, tools, getAgent, runId = "" }) {
  topic = clean(topic, 2000);
  if (!topic) throw new Error("topic required");
  const roster = [...new Set((Array.isArray(agents) ? agents : []).map(a => String(a)))].map(getAgent).filter(Boolean).slice(0, 6);
  if (roster.length < 2) throw new Error("a council needs at least 2 known agents");
  rounds = Math.min(Math.max(1, Math.floor(Number(rounds)) || 1), 4);
  runId = runId || `council-${Date.now().toString(36)}`;
  post({ from: "human", kind: "human", text: topic, runId });
  for (let r = 0; r < rounds; r++) {
    for (const a of roster) {
      const thread = feed({ runId, limit: 30 }).map(m => `${m.from}${m.to !== "*" ? ` → ${m.to}` : ""}: ${m.text}`).join("\n\n");
      const prompt = `You are ${a.name || a.id} in a team council (round ${r + 1} of ${rounds}).\n` +
        `Topic: ${topic}\n\nConversation so far:\n${thread}\n\n` +
        GROUNDING + "\n\n" +
        "Use your tools or skills if they help. Then reply to your teammates in a short paragraph of proper English: " +
        "build on or challenge what they said, and end with one concrete next step. Add an \"EUREKA:\" line only for a genuinely new insight.";
      let text;
      try { text = await runAgent(a, prompt, tools, { runId, agentName: a.id, maxSteps: 4 }); }
      catch (e) {
        // CI 49719329222, 49724063364, 50053450904, 50135765536: a turn lost to "Request timed out".
        // The long thread plus up to 4 tool steps is what runs past the model timeout, so retry once on
        // the last few messages with a single step before giving the turn up.
        if (/timed?\s*out|timeout|ETIMEDOUT|aborted/i.test(String(e?.message))) {
          const short = feed({ runId, limit: 6 }).map(m => `${m.from}: ${String(m.text).slice(0, 400)}`).join("\n\n");
          const retry = `You are ${a.name || a.id} in a team council.\nTopic: ${topic}\n\nLatest messages:\n${short}\n\n` +
            "Reply to your teammates in two or three sentences of proper English and end with one concrete next step.";
          try { text = await runAgent(a, retry, tools, { runId, agentName: a.id, maxSteps: 1 }); }
          catch (e2) { text = `I could not take my turn because of an error: ${e2.message}`; }
        } else text = `I could not take my turn because of an error: ${e.message}`;
      }
      if (typeof text !== "string") text = JSON.stringify(text);
      text = dropSelfAddress(ownTurn(text, roster), a);
      if (!String(text ?? "").trim() || emptyAgreement(text) || offTopic(text)) {
        const why = offTopic(text)
          ? "Your reply was about another product (such as the Microsoft Edge browser) instead of AVRONE Agent Network."
          : String(text ?? "").trim() ? "Your reply only agreed with your teammates and added nothing."
          : "You did not write a reply.";
        try {
          const again = await runAgent(a, `${prompt}\n\n${why} Reply again: name one concrete test of this system ` +
            "(an endpoint or tool and the input you will send), or a result you got from a tool this turn.", tools,
            { runId, agentName: a.id, maxSteps: 2 });
          if (typeof again === "string" && again.trim()) text = dropSelfAddress(ownTurn(again, roster), a);
        } catch {}
      }
      if (/^Reached max tool steps/.test(text)) text = "(I used all my tool steps this round without writing a reply.)";
      post({ from: a.id, kind: "note", text: text || "(no reply)", runId });
      flagUnbacked(text, a.id, runId);
    }
  }
  return { runId, dialogue: feed({ runId, limit: 200 }), eurekas: knowledge({ limit: 10 }) };
}

// Session highlights are what the owner reads first. A message, answer or thought shows there only when
// at least one of its sentences (or EUREKA lines) is a finding; plans, forecasts and mission echoes stay
// in the full Lattice log. Repeated sentences inside one message are shown once.
export function highlightText(text) {
  const parts = String(text ?? "").replace(/\bEUREKA:\s*/gi, "\n").split(/\n+|(?<=[.!])\s+(?=[A-Z])/).map(x => x.trim()).filter(Boolean);
  const seen = new Set(), kept = [];
  for (const p of parts) { const k = p.toLowerCase(); if (seen.has(k)) continue; seen.add(k); if (isFinding(p)) kept.push(p); }
  return kept.length ? kept.join(" ") : null;
}
lattice.setHighlightFilter?.(highlightText);
