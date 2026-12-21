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

// CI 50191220873 (round 55 run, crowos): session highlights that were plans, guesses or empty status, not findings.
NOT_A_FINDING.push(
  // "…no recorded edge cases… This suggests that our current understanding… is complete." An empty board proves nothing.
  /\b(suggests|means|shows|indicates|confirms)\s+that\s+(our|the)\s+(current\s+)?(understanding|knowledge|coverage|picture)\b[^.]{0,120}\b(complete|sufficient|comprehensive|thorough)\b/i,
  // CI 50216573405: "the team knowledge board is empty, suggesting that all potential edge cases have likely been identified and tested"
  /\b(empty|no\s+recorded|nothing\s+recorded|no\s+known)\b[^.]{0,120}\b(suggest(s|ing)?|mean(s|ing)?|impl(y|ies|ying)|indicat(es|ing))\s+that\b[^.]{0,120}\b(identified|tested|covered|handled|complete|resolved)\b/i,
  // "…confirming that the environment is correctly set up…", "The environment is correctly configured… without any issues…"
  /\b(environment|system|setup|configuration|everything)\s+is\s+(correctly|properly|fully)\s+(set up|configured|working)\b/i,
  // CI 50219774786, put on the eureka board: "Given the current state of our knowledge base, we don't have any existing entries that specify edge cases."
  /\b(we\s+(do\s*n[o']t|don't)\s+have|there\s+are\s+no|(it|the\s+\w+)\s+(has|contains)\s+no)\s+(any\s+)?(existing\s+|recorded\s+)?(entries|records|findings|notes)\b/i,
  // the standing mission read back as a discovery: "Every agent and spawned agent has its own node, allowing for…"
  /\bevery\s+agent(\s+and\s+spawned\s+agent)?\s+has\s+its\s+own\s+node\b/i,
  // CI 50238185906: generic advice put on the board as eurekas
  /\b(can|could|should)\s+be\s+(further\s+)?(refined|improved|enhanced|extended)\s+to\s+include\b/i,
  /\bwhich\s+(are|is)\s+crucial\s+for\s+(robustness|reliability|usability|production)\b/i,
  // CI 50585793538: "A potential edge case could be a function call with multiple arguments, such as `.*\(.*\).*`…"
  /\b(a|one|another)\s+(potential|possible)\s+edge\s+case\s+(could|might|would|may)\s+be\b/i,
  // CI 50591046089: net-scout (0 tool calls) "The user interface for creating agents... is intuitive and straightforward, with no immediate issues."
  /\b(intuitive|user[\s-]?friendly)\b/i,
  // CI 50594114303: grok-main posted the web.search guard's own hint as a eureka:
  // "This system's edge cases can be found in its own source code, which we can search directly."
  /\b(edge\s+cases?|bugs?|answers?)\b[^.]{0,40}\bcan\s+be\s+found\s+in\s+(its|the|our)\s+(own\s+)?(source|code)/i,
  /\b(the\s+)?src\b[^.]{0,30}\bcontains\s+the\s+core\s+functionality\b/i,
  // CI 50702510824: edge-critic eureka "The identified comments provide clear indicators of potential edge cases that require testing…"
  /\b(indicators?|signs?|hints?)\s+of\s+(potential|possible)\s+edge\s+cases?\b/i,
  /\b(potential|possible)\s+edge\s+cases?\s+(that\s+)?(require|need|warrant)\s+(further\s+)?testing\b/i,
  /\b(straightforward|seamless)\b[^.]{0,80}\bno\s+(immediate\s+)?(issues|problems)\b/i,
  // a terminal echo read as proof about a feature: "...supports basic command execution", "can execute basic shell commands"
  /\b(supports?|can\s+execute|appears\s+to\s+support)\s+basic\s+(shell\s+)?commands?(\s+execution)?\b/i,
  // CI 50241692001: Microsoft Edge pages read as facts about this system; hypotheticals and directory listings as eurekas
  /\bmicrosoft\s+edge\b|\bedge('s)?\s+(handles|browser|features?)\b/i,
  /\b(test(\s+case)?|scenario|approach)\s+(\w+\s+){0,4}could\s+involve\b/i,
  /\bthis\s+suggests\s+(that\s+)?we\s+(can|could|should|might)\b/i,
  // CI 50355655292: a file that lacks a word, posted as a eureka; and a plan posted as one
  /\b(file|directory|folder|module|page)\s+(does\s+not|doesn't)\s+(mention|contain|include|list|have)\b/i,
  /\bno\s+teammates?\s+(has|have)\s+identified\b/i,
  /^\s*the\s+(most\s+(pressing|important|urgent)\s+)?next\s+step\s+is\b/i,
  // "I have discovered that simulating… with curl… can be a powerful way to test…": a method guessed, nothing run
  /\b(discovered|found|learned|realized|noticed)\s+that\b[^.]{0,200}\b(can|could|may|might|would)\s+be\s+(a|an)\s+([a-z-]+\s+){0,2}(way|approach|method|tool|technique|starting point)\b/i,
  // "I need to test…", "I will use the network simulation tool available on my node…", "I will first check…"
  /^(i|we)\s+(need|plan|intend|want|aim|hope)\s+to\b/i,
  /\b(i|we)\s+will\s+(first\s+|then\s+|now\s+)?(use|run|test|check|look|create|write|try|start|begin|simulate|validate|investigate|explore|examine)\b/i,
  // "Creating a new agent… is a solid starting point."
  /\bis\s+a\s+(solid|good|great|natural|sensible|reasonable)\s+(starting point|first step|place to start|foundation)\b/i,
  // "The new agent creation and validation process has been initiated successfully." Status with nothing in it.
  /\b(process|task|effort|work|step|plan)\s+(has|have)\s+been\s+(initiated|started|kicked off|launched|set in motion|begun)(\s+successfully)?\s*[.!]?$/i,
);

// CI 50135765536: grok-main filed "The system successfully created an agent." when its only tool call was
// an invented mcp.filesystem.append_file. A claim that something was done needs a tool call of the agent's
// own that worked; without one it is a story, not a finding.
// CI 50167157711 (round 53 run): "The draft test plan… has been shared with the team" and "I've drafted the
// agenda for our meeting…" when the only calls were team.knowledge and team.say: no plan, file or card
// existed. Drafting, sharing, sending, testing and verifying are claims of work too, active or passive.
const DONE_VERBS = "created|added|installed|ran|run|executed|deployed|written|wrote|updated|built|fixed|patched|started|launched|drafted|shared|sent|prepared|completed|finished|tested|verified|confirmed|scheduled|uploaded|saved|implemented|initiated|proposed|stored|recorded|discovered|create|write|run|use|configure|customi[sz]e|add|build";
const DONE = new RegExp(`\\b(successfully|i\\s+have|i've|we\\s+have|we've|(has|have)\\s+(now\\s+)?been)\\s+(${DONE_VERBS})\\b|\\b(${DONE_VERBS})\\s+(\\w+\\s+){0,3}successfully\\b`, "i");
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

export function isFinding(t) {
  const s = String(t || "").trim();
  if (s.length < 20 || /\?\s*$/.test(s)) return false;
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

// CI 50698525087: after harness.read the council answered "It seems you've provided a comprehensive set of functions…",
// thanking a person for its own tool output. The agent made that call; say so.
export function ownOutput(text) {
  return String(text ?? "").replace(/(^|[.!?]\s+)(?:it\s+(?:seems|looks\s+like|appears)\s+(?:that\s+)?)?you(?:'ve|\s+have)\s+(?:provided|shared|given|sent)(?:\s+(?:me|us))?\s+(?:with\s+)?/gi,
    (m, lead) => `${lead}My tool output shows `)
    // CI 50702510824: "Based on the provided code snippet, it appears…" after its own harness.read
    .replace(/\bbased\s+on\s+the\s+(code\s+snippet|code|snippet|output|file)\s+you(?:'ve|\s+have)?\s+(provided|shared)\b/gi, "Based on my tool output")
    .replace(/\bbased\s+on\s+the\s+provided\s+(code\s+snippet|code|snippet|file)\b/gi, "Based on my tool output");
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
      text = ownOutput(dropSelfAddress(ownTurn(text, roster), a));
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
// With the event, a part that claims work its agent never backed with a call that acts is dropped too
// (CI 50216573405: grok-engineer's eureka "Users can successfully create agents…" came with no tool call).
export function highlightText(text, ev = null) {
  const parts = String(text ?? "").replace(/\bEUREKA:\s*/gi, "\n").split(/\n+|(?<=[.!])\s+(?=[A-Z])/).map(x => x.trim()).filter(Boolean);
  const seen = new Set(), kept = [];
  for (const p of parts) { const k = p.toLowerCase(); if (seen.has(k)) continue; seen.add(k); if (isFinding(p) && !(ev?.agent && unbackedSuccess(p, ev.agent))) kept.push(p); }
  return kept.length ? kept.join(" ") : null;
}
lattice.setHighlightFilter?.(highlightText);
