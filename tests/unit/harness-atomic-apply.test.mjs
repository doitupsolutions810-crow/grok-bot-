import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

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
      ],
      baseFiles: [
        { path: "docs/release-notes.md", sha256: crypto.createHash("sha256").update("original release notes\n").digest("hex"), parentState: "directory" },
        { path: "docs/blocker/child.md", sha256: null, parentState: "blocked" }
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


test("harness refuses a passing proposal when a target changed after testing", async () => {
  const priorRoot = process.env.HARNESS_ROOT;
  const priorData = process.env.DATA_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-stale-root-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "harness-stale-data-"));
  try {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "target.md"), "tested source\n");
    const id = "p-stale" + Date.now().toString(36);
    const proposal = {
      id, agent: "engineer", title: "must not overwrite a newer file", status: "passed",
      files: [{ path: "docs/target.md", content: "proposal output\n" }],
      baseFiles: [{ path: "docs/target.md", sha256: crypto.createHash("sha256").update("tested source\n").digest("hex"), parentState: "directory" }]
    };
    const dir = path.join(data, "proposals", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "proposal.json"), JSON.stringify(proposal, null, 2));
    process.env.HARNESS_ROOT = root;
    process.env.DATA_DIR = data;
    const harness = await import("../../src/agents/harness.js?stale-apply=" + Date.now());
    fs.writeFileSync(path.join(root, "docs", "target.md"), "newer owner change\n");
    assert.throws(() => harness.applyProposal(proposal, "owner"), /source changed since it was tested/);
    assert.equal(fs.readFileSync(path.join(root, "docs", "target.md"), "utf8"), "newer owner change\n");
    assert.equal(proposal.status, "passed");
  } finally {
    if (priorRoot === undefined) delete process.env.HARNESS_ROOT; else process.env.HARNESS_ROOT = priorRoot;
    if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test("harness refuses a proposal when a formerly absent target appears after testing", async () => {
  const priorRoot = process.env.HARNESS_ROOT;
  const priorData = process.env.DATA_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-new-target-root-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "harness-new-target-data-"));
  try {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    const id = "p-newtarget" + Date.now().toString(36);
    const proposal = {
      id, agent: "engineer", title: "must not overwrite a file created after tests", status: "passed",
      files: [{ path: "docs/new.md", content: "proposal output\n" }],
      baseFiles: [{ path: "docs/new.md", sha256: null, parentState: "directory" }]
    };
    const dir = path.join(data, "proposals", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "proposal.json"), JSON.stringify(proposal, null, 2));
    process.env.HARNESS_ROOT = root;
    process.env.DATA_DIR = data;
    const harness = await import("../../src/agents/harness.js?new-target=" + Date.now());
    fs.writeFileSync(path.join(root, "docs", "new.md"), "new owner file\n");
    assert.throws(() => harness.applyProposal(proposal, "owner"), /source changed since it was tested/);
    assert.equal(fs.readFileSync(path.join(root, "docs", "new.md"), "utf8"), "new owner file\n");
  } finally {
    if (priorRoot === undefined) delete process.env.HARNESS_ROOT; else process.env.HARNESS_ROOT = priorRoot;
    if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test("harness refuses legacy proposals without a tested source snapshot", async () => {
  const priorRoot = process.env.HARNESS_ROOT;
  const priorData = process.env.DATA_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-legacy-root-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "harness-legacy-data-"));
  try {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "legacy.md"), "legacy\n");
    const id = "p-legacy" + Date.now().toString(36);
    const proposal = { id, agent: "engineer", title: "legacy proposal", status: "passed",
      files: [{ path: "docs/legacy.md", content: "should not apply\n" }] };
    const dir = path.join(data, "proposals", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "proposal.json"), JSON.stringify(proposal, null, 2));
    process.env.HARNESS_ROOT = root;
    process.env.DATA_DIR = data;
    const harness = await import("../../src/agents/harness.js?legacy=" + Date.now());
    assert.throws(() => harness.applyProposal(proposal, "owner"), /no tested source snapshot/);
    assert.equal(fs.readFileSync(path.join(root, "docs", "legacy.md"), "utf8"), "legacy\n");
  } finally {
    if (priorRoot === undefined) delete process.env.HARNESS_ROOT; else process.env.HARNESS_ROOT = priorRoot;
    if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});
