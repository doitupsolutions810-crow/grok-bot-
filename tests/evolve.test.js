import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("evolution report flags empty replies and skips corrupt log lines", () => {
  const root = mkdtempSync(join(tmpdir(), "avrone-evolve-"));
  try {
    const data = join(root, "data");
    const skills = join(root, "skills");
    mkdirSync(data, { recursive: true });
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(data, "run.jsonl"), [
      JSON.stringify({ kind: "agent.empty_reply" }),
      JSON.stringify({ kind: "tool.error", tool: "fs_write", error: "bounded test failure" }),
      "{corrupt json line"
    ].join("\n"));
    const result = spawnSync(process.execPath, ["scripts/evolve.js", "--check"], {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: data, SKILLS_DIR: skills },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /agent\.empty_reply: 1/);
    assert.match(result.stdout, /1 empty agent reply event\(s\) recorded/);
    assert.match(result.stdout, /1 error events recorded/);
    assert.match(result.stdout, /existing one-turn recovery path resolves them/);
    assert.match(result.stdout, /\[evolve\] loop OK: EVOLVE\.md written/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
