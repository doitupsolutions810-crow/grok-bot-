import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { generateEvolutionReport, listSkills, scanRuns, writeReport } from "../../scripts/evolve-report.js";

const roots = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "avrone-evolve-report-"));
  roots.push(root);
  const data = join(root, "data");
  const skills = join(root, "skills");
  mkdirSync(data);
  mkdirSync(skills);
  return { root, data, skills };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("scan counts valid events and skips corrupt JSONL lines", () => {
  const { data } = fixture();
  writeFileSync(join(data, "run.jsonl"), [
    JSON.stringify({ kind: "tool_call", tool: "terminal" }),
    "{malformed",
    JSON.stringify({ kind: "tool_error", tool: "browser", error: "failed" }),
    JSON.stringify({ kind: "say", text: "hello" }),
    "",
  ].join("\n"));
  const result = scanRuns(data);
  assert.equal(result.files, 1);
  assert.equal(result.events, 3);
  assert.equal(result.errors, 1);
  assert.equal(result.corruptLines, 1);
  assert.equal(result.toolCalls.terminal, 1);
  assert.equal(result.toolCalls.browser, 1);
});

test("scan ignores symlinked log files and symlinked directories", () => {
  const { root, data } = fixture();
  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, JSON.stringify({ kind: "tool_call", tool: "secret" }));
  symlinkSync(outside, join(data, "linked.jsonl"));
  const outsideDir = join(root, "outside-dir");
  mkdirSync(outsideDir);
  writeFileSync(join(outsideDir, "escaped.jsonl"), JSON.stringify({ kind: "tool_call", tool: "escaped" }));
  symlinkSync(outsideDir, join(data, "linked-dir"));

  const result = scanRuns(data);
  assert.equal(result.events, 0);
  assert.equal(result.toolCalls.secret, undefined);
  assert.equal(result.toolCalls.escaped, undefined);
  assert.equal(result.skippedFiles, 2);
});

test("scan enforces per-file and aggregate byte limits", () => {
  const { data } = fixture();
  writeFileSync(join(data, "large.jsonl"), "x".repeat(40));
  writeFileSync(join(data, "small.jsonl"), JSON.stringify({ kind: "say" }));
  const result = scanRuns(data, { maxFileBytes: 24, maxTotalBytes: 64 });
  assert.equal(result.skippedFiles, 1);
  assert.equal(result.truncated, true);
  assert.ok(result.bytesRead <= 64);
});

test("aggregate byte budget caps total bytes across multiple log files", () => {
  const { data } = fixture();
  writeFileSync(join(data, "a.jsonl"), JSON.stringify({ kind: "a" }));
  writeFileSync(join(data, "b.jsonl"), JSON.stringify({ kind: "b" }));
  const result = scanRuns(data, { maxFileBytes: 64, maxTotalBytes: 20 });
  assert.ok(result.bytesRead <= 20);
  assert.equal(result.skippedFiles, 1);
  assert.equal(result.truncated, true);
});

test("prototype-like event names remain ordinary counted keys", () => {
  const { data } = fixture();
  writeFileSync(join(data, "keys.jsonl"), JSON.stringify({ kind: "__proto__", tool: "__proto__" }));
  const result = scanRuns(data);
  assert.equal(result.byKind.__proto__, 1);
  assert.equal(result.toolCalls.__proto__, undefined);
});

test("scan bounds file count and recursion depth", () => {
  const { data } = fixture();
  writeFileSync(join(data, "one.jsonl"), JSON.stringify({ kind: "say" }));
  mkdirSync(join(data, "nested"));
  mkdirSync(join(data, "nested", "deeper"));
  writeFileSync(join(data, "nested", "deeper", "two.jsonl"), JSON.stringify({ kind: "say" }));
  const result = scanRuns(data, { maxFiles: 1, maxDepth: 1 });
  assert.ok(result.files <= 1);
  assert.equal(result.truncated, true);
});

test("scan enforces the directory-entry ceiling while streaming entries", () => {
  const { data } = fixture();
  for (let index = 0; index < 6; index++) {
    writeFileSync(join(data, `run-${index}.jsonl`), JSON.stringify({ kind: "say" }));
  }
  const result = scanRuns(data, { maxEntries: 2 });
  assert.ok(result.files <= 2);
  assert.ok(result.events <= 2);
  assert.equal(result.truncated, true);
});

test("scan caps event volume and distinct aggregation keys", () => {
  const { data } = fixture();
  const events = Array.from({ length: 8 }, (_, index) => JSON.stringify({
    kind: "tool_call",
    tool: `tool-${index}`,
  }));
  writeFileSync(join(data, "many.jsonl"), events.join("\n"));
  const result = scanRuns(data, { maxEvents: 4, maxUniqueTools: 2, maxUniqueKinds: 2 });
  assert.equal(result.events, 4);
  assert.equal(result.toolCalls["tool-0"], 1);
  assert.equal(result.toolCalls["tool-1"], 1);
  assert.equal(Object.keys(result.toolCalls).length, 2);
  assert.equal(result.truncated, true);
});

test("skill listing excludes symbolic links and sorts entries", () => {
  const { root, skills } = fixture();
  mkdirSync(join(skills, "zeta"));
  writeFileSync(join(skills, "alpha.md"), "# alpha");
  const outside = join(root, "outside.md");
  writeFileSync(outside, "# outside");
  symlinkSync(outside, join(skills, "external.md"));
  assert.deepEqual(listSkills(skills), ["alpha.md", "zeta"]);
});

test("report escaping prevents names from injecting Markdown structure", () => {
  const { data, skills } = fixture();
  writeFileSync(join(data, "run.jsonl"), JSON.stringify({ kind: "tool_call", tool: "``[link](https://invalid)" }));
  const result = scanRuns(data);
  const { markdown } = generateEvolutionReport(data, skills, { generatedAt: "2026-12-29T00:00:00.000Z" });
  assert.equal(result.events, 1);
  const toolLine = markdown.split("\n").find(line => line.includes("[link]"));
  assert.ok(toolLine.startsWith("- ```"));
  assert.ok(toolLine.endsWith("```: 1"));
});

test("atomic report write replaces an EVOLVE.md symlink without touching its target", () => {
  const { root, data } = fixture();
  const victim = join(root, "important.txt");
  writeFileSync(victim, "preserve this");
  symlinkSync(victim, join(data, "EVOLVE.md"));
  const written = writeReport(data, "# safe report\n");
  assert.equal(readFileSync(victim, "utf8"), "preserve this");
  assert.equal(readFileSync(written, "utf8"), "# safe report\n");
  assert.equal(lstatSync(written).isSymbolicLink(), false);
  assert.equal(lstatSync(written).isFile(), true);
});

test("a missing data directory is created and produces a report", () => {
  const { root, skills } = fixture();
  const missingData = join(root, "new-data");
  const output = generateEvolutionReport(missingData, skills, { generatedAt: "2026-12-29T00:00:00.000Z" });
  assert.equal(lstatSync(output.output).isFile(), true);
  assert.ok(output.markdown.includes("bounded scan: complete"));
});
