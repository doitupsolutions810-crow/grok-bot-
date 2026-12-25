import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("harness apply rolls back earlier files when a later file write fails", async () => {
  const priorRoot = process.env.HARNESS_ROOT;
  const priorData = process.env.DATA_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-atomic-root-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "harness-atomic-data-"));
  try {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "release-notes.md"), "original release notes\n");
    fs.writeFileSync(path.join(root, "docs", "blocker"), "not a directory\n");
    const id = "p-atomic" + Date.now().toString(36);
    const proposal = {
      id, agent: "edge-critic", title: "atomic apply rollback regression",
      status: "passed", createdAt: new Date().toISOString(),
      files: [
        { path: "docs/release-notes.md", content: "partially applied release notes\n" },
        { path: "docs/blocker/child.md", content: "this write must fail\n" }
      ]
    };
    const proposalDir = path.join(data, "proposals", id);
    fs.mkdirSync(proposalDir, { recursive: true });
    fs.writeFileSync(path.join(proposalDir, "proposal.json"), JSON.stringify(proposal, null, 2));
    process.env.HARNESS_ROOT = root;
    process.env.DATA_DIR = data;
    const harness = await import("../../src/agents/harness.js?atomic-rollback=" + Date.now());
    assert.throws(() => harness.applyProposal(proposal, "owner"));
    assert.equal(
      fs.readFileSync(path.join(root, "docs", "release-notes.md"), "utf8"),
      "original release notes\n",
      "failed multi-file apply must restore files already written"
    );
    assert.equal(proposal.status, "passed", "failed application must not be recorded as applied");
  } finally {
    if (priorRoot === undefined) delete process.env.HARNESS_ROOT; else process.env.HARNESS_ROOT = priorRoot;
    if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});
