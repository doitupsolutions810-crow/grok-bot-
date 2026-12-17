import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSwarmExecutor, canonicalJson } from "../src/swarm/executor.js";
import { WorkspaceLifecycle, WorkspaceConflictError } from "../src/swarm/workspace-lifecycle.js";

const executorId = "spiffe://test/executor";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
const sha = value => "sha256:" + createHash("sha256").update(String(value), "utf8").digest("hex");
const tenantDigest = tenant => sha(tenant);
const workspaceId = () => "swarm-" + randomUUID().replace(/-/g, "").slice(0, 32);

function makeStore({ now = () => 1_800_000_000_000, retentionMs = 1000, instanceId = randomUUID() } = {}) {
  const root = mkdtempSync(join(tmpdir(), "grok-workspace-lifecycle-"));
  const store = new WorkspaceLifecycle({
    dbPath: join(root, "state", "workspaces.sqlite3"),
    retentionMs, cleanupLeaseMs: 10_000, staleInstanceMs: 30_000,
    now, instanceId, executorId, privateKeyPem
  });
  return { root, store, close() { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

function evidence({ tenant, jobId, role = "coder", runId, lifecycleState = "completed" }) {
  return {
    schema: "grokbot.swarm-evidence/v1",
    job_id: jobId,
    tenant_digest: tenantDigest(tenant),
    role,
    executor: executorId,
    run_id: runId,
    status: lifecycleState === "completed" ? "succeeded" : "failed",
    lifecycle_state: lifecycleState,
    started_at: "2026-12-16T00:00:00.000Z",
    completed_at: "2026-12-16T00:00:03.000Z",
    answer_digest: sha("verified answer"),
    tool_results: [{ tool: "terminal", ok: true, exitCode: 0 }],
    report: { artifacts: [{ path: "src/result.js", sha256: sha("artifact") }] }
  };
}
function signEvidence(item) {
  return sign(null, Buffer.from(canonicalJson(item), "utf8"), privateKey).toString("base64");
}
function beginAndFinish(store, tenant, jobId, { role = "coder", agent = workspaceId(), runId = randomUUID(), status = "completed" } = {}) {
  store.begin({ tenant, jobId, role, runId, workspaceAgent: agent });
  const item = evidence({ tenant, jobId, role, runId, lifecycleState: status });
  const signature = signEvidence(item);
  const saved = store.finish({ tenant, jobId, status, evidence: item, evidenceSignature: signature });
  return { agent, runId, item, signature, saved };
}

test("lifecycle database is pre-created as a private single-link file", t => {
  const fixture = makeStore();
  t.after(() => fixture.close());
  const info = statSync(fixture.store.dbPath);
  assert.equal(info.nlink, 1);
  assert.equal(info.mode & 0o777, 0o600);
});

test("lifecycle rejects database symlinks, hard links and symlinked ancestors", t => {
  const root = mkdtempSync(join(tmpdir(), "grok-workspace-lifecycle-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(state);
  const target = join(state, "target.sqlite3");
  writeFileSync(target, "");
  symlinkSync(target, join(state, "symlink.sqlite3"));
  linkSync(target, join(state, "hardlink.sqlite3"));

  const options = { executorId, privateKeyPem };
  assert.throws(() => new WorkspaceLifecycle({ ...options, dbPath: join(state, "symlink.sqlite3") }));
  assert.throws(() => new WorkspaceLifecycle({ ...options, dbPath: join(state, "hardlink.sqlite3") }),
    /single-link/);

  const real = join(root, "real");
  mkdirSync(real);
  symlinkSync(real, join(root, "alias"));
  assert.throws(() => new WorkspaceLifecycle({ ...options, dbPath: join(root, "alias", "nested", "store.sqlite3") }),
    /symlinks/);
  assert.equal(existsSync(join(real, "nested")), false,
    "the component walk must reject the symlink before creating a directory through it");
});

test("signed evidence is verified and persisted before coordinator acceptance and cleanup", async t => {
  let now = 1_800_000_000_000;
  const fixture = makeStore({ now: () => now, retentionMs: 1000 });
  t.after(() => fixture.close());
  const { store } = fixture;
  const tenant = "tenant-a", jobId = "job-100";
  const run = beginAndFinish(store, tenant, jobId);
  const initial = store.get({ tenant, jobId });
  assert.equal(initial.status, "completed");
  assert.equal(initial.evidenceDigest, run.saved.evidenceDigest);
  assert.equal(initial.acceptedAt, null);
  assert.deepEqual(store.claimExpired(), [], "unacknowledged evidence must never be cleaned");

  assert.throws(() => store.acknowledge({
    tenant, jobId, evidenceSignature: "wrong-signature", evidenceDigest: run.saved.evidenceDigest
  }), WorkspaceConflictError);
  assert.throws(() => store.acknowledge({
    tenant, jobId, evidenceSignature: run.signature, evidenceDigest: "wrong-digest"
  }), WorkspaceConflictError);

  const accepted = store.acknowledge({
    tenant, jobId, evidenceSignature: run.signature, evidenceDigest: run.saved.evidenceDigest
  });
  assert.equal(accepted.accepted, true);
  assert.equal(store.acknowledge({
    tenant, jobId, evidenceSignature: run.signature, evidenceDigest: run.saved.evidenceDigest
  }).idempotent, true);

  now += 999;
  assert.deepEqual(store.claimExpired(), [], "retention deadline is exclusive until reached");
  now += 1;
  const cleaned = await store.cleanupEligible(async id => {
    assert.equal(id, run.agent);
    return { ok: true, removed: true };
  });
  assert.equal(cleaned.expired.length, 1);
  const final = store.get({ tenant, jobId });
  assert.equal(final.status, "expired");
  assert.equal(final.evidenceDigest, run.saved.evidenceDigest, "signed evidence is retained after workspace files are removed");
});

test("rejects unsigned, tampered, wrong-run and wrong-role evidence without changing active state", t => {
  const fixture = makeStore(); t.after(() => fixture.close());
  const { store } = fixture;
  const tenant = "tenant-b", jobId = "job-101", runId = randomUUID();
  store.begin({ tenant, jobId, role: "coder", runId, workspaceAgent: workspaceId() });
  const item = evidence({ tenant, jobId, role: "coder", runId });
  assert.throws(() => store.finish({
    tenant, jobId, status: "completed", evidence: item, evidenceSignature: "A".repeat(88)
  }), /malformed|verification/);
  const badRun = { ...item, run_id: randomUUID() };
  assert.throws(() => store.finish({
    tenant, jobId, status: "completed", evidence: badRun, evidenceSignature: signEvidence(badRun)
  }), /identity/);
  const badRole = { ...item, role: "governance" };
  assert.throws(() => store.finish({
    tenant, jobId, status: "completed", evidence: badRole, evidenceSignature: signEvidence(badRole)
  }), /identity/);
  assert.equal(store.get({ tenant, jobId }).status, "active");
  const goodSignature = signEvidence(item);
  const completed = store.finish({ tenant, jobId, status: "completed", evidence: item, evidenceSignature: goodSignature });
  assert.ok(completed.evidenceDigest);
});

test("tenant/job identity is isolated and a completed job ID cannot be reused", t => {
  const fixture = makeStore(); t.after(() => fixture.close());
  const { store } = fixture;
  const a = beginAndFinish(store, "tenant-one", "same-job");
  const b = beginAndFinish(store, "tenant-two", "same-job");
  assert.notEqual(a.agent, b.agent);
  assert.equal(store.get({ tenant: "tenant-one", jobId: "same-job" }).workspaceAgent, a.agent);
  assert.equal(store.get({ tenant: "tenant-two", jobId: "same-job" }).workspaceAgent, b.agent);
  assert.equal(store.get({ tenant: "tenant-three", jobId: "same-job" }), null);
  assert.throws(() => store.begin({
    tenant: "tenant-one", jobId: "same-job", role: "coder",
    runId: randomUUID(), workspaceAgent: workspaceId()
  }), WorkspaceConflictError);
});

test("cleanup failures, disk-full and interrupted deletion are retryable without erasing the evidence", async t => {
  let now = 1_800_000_000_000;
  const fixture = makeStore({ now: () => now, retentionMs: 0 }); t.after(() => fixture.close());
  const { store } = fixture;
  const run = beginAndFinish(store, "tenant-cleanup", "job-cleanup");
  store.acknowledge({
    tenant: "tenant-cleanup", jobId: "job-cleanup",
    evidenceSignature: run.signature, evidenceDigest: run.saved.evidenceDigest
  });
  const failed = await store.cleanupEligible(async () => ({ ok: false, error: "disk full" }));
  assert.equal(failed.failed.length, 1);
  const afterFailure = store.get({ tenant: "tenant-cleanup", jobId: "job-cleanup" });
  assert.equal(afterFailure.status, "completed");
  assert.match(afterFailure.cleanupError, /disk full/);
  assert.equal(afterFailure.cleanupAttempts, 1);
  const success = await store.cleanupEligible(async () => ({ ok: true, removed: true }));
  assert.equal(success.expired.length, 1);
  const afterSuccess = store.get({ tenant: "tenant-cleanup", jobId: "job-cleanup" });
  assert.equal(afterSuccess.status, "expired");
  assert.equal(afterSuccess.evidenceSignature, run.signature);
});

test("two cleanup workers cannot claim the same workspace lease concurrently", t => {
  let now = 1_800_000_000_000;
  const root = mkdtempSync(join(tmpdir(), "grok-workspace-lifecycle-race-"));
  const dbPath = join(root, "state", "workspaces.sqlite3");
  const options = {
    dbPath, retentionMs: 0, cleanupLeaseMs: 10_000, staleInstanceMs: 30_000,
    now: () => now, executorId, privateKeyPem
  };
  const a = new WorkspaceLifecycle({ ...options, instanceId: "instance-worker-a" });
  const b = new WorkspaceLifecycle({ ...options, instanceId: "instance-worker-b" });
  t.after(() => { a.close(); b.close(); rmSync(root, { recursive: true, force: true }); });
  const run = beginAndFinish(a, "tenant-race", "job-race");
  a.acknowledge({
    tenant: "tenant-race", jobId: "job-race",
    evidenceSignature: run.signature, evidenceDigest: run.saved.evidenceDigest
  });
  assert.equal(a.claimExpired().length, 1);
  assert.deepEqual(b.claimExpired(), []);
  now += 10_001;
  assert.equal(b.claimExpired().length, 1, "an expired cleanup lease can be reclaimed");
});

test("startup recovery signs interrupted work as failed but does not auto-accept or delete it", t => {
  let now = 1_800_000_000_000;
  const root = mkdtempSync(join(tmpdir(), "grok-workspace-recovery-"));
  const dbPath = join(root, "state", "workspaces.sqlite3");
  const options = { dbPath, now: () => now, retentionMs: 1000, cleanupLeaseMs: 10_000,
    staleInstanceMs: 30_000, executorId, privateKeyPem };
  const oldStore = new WorkspaceLifecycle({ ...options, instanceId: "instance-old-owner" });
  const newStore = new WorkspaceLifecycle({ ...options, instanceId: "instance-recovery" });
  t.after(() => { oldStore.close(); newStore.close(); rmSync(root, { recursive: true, force: true }); });
  const tenant = "tenant-restart", jobId = "job-restart", runId = randomUUID();
  const workspaceAgent = workspaceId();
  oldStore.begin({ tenant, jobId, role: "tester", runId, workspaceAgent });
  now += 31_000;
  const recovery = newStore.recoverInterrupted();
  assert.equal(recovery.recovered, 1);
  const record = newStore.get({ tenant, jobId });
  assert.equal(record.status, "failed");
  assert.equal(record.acceptedAt, null);
  assert.equal(record.evidence.report.interrupted, true);
  assert.match(record.evidenceDigest, /^sha256:[a-f0-9]{64}$/);
  const signatureValid = verify(null, Buffer.from(canonicalJson(record.evidence)), publicKey, Buffer.from(record.evidenceSignature, "base64"));
  assert.equal(signatureValid, true);
  assert.deepEqual(newStore.claimExpired(), []);
});

test("a live instance heartbeat prevents another instance from recovering its active job", t => {
  let now = 1_800_000_000_000;
  const root = mkdtempSync(join(tmpdir(), "grok-workspace-heartbeat-"));
  const dbPath = join(root, "state", "workspaces.sqlite3");
  const options = { dbPath, now: () => now, retentionMs: 1000, cleanupLeaseMs: 10_000,
    staleInstanceMs: 30_000, executorId, privateKeyPem };
  const owner = new WorkspaceLifecycle({ ...options, instanceId: "instance-live-owner" });
  const observer = new WorkspaceLifecycle({ ...options, instanceId: "instance-observer" });
  t.after(() => { owner.close(); observer.close(); rmSync(root, { recursive: true, force: true }); });
  owner.begin({ tenant: "tenant-live", jobId: "job-live", role: "debugger", runId: randomUUID(), workspaceAgent: workspaceId() });
  now += 10_000;
  owner.heartbeat();
  now += 25_000;
  assert.equal(observer.recoverInterrupted().recovered, 0);
  assert.equal(observer.get({ tenant: "tenant-live", jobId: "job-live" }).status, "active");
});

test("executor registers unique workspace, persists signed evidence and rejects job reuse", async t => {
  const fixture = makeStore({ retentionMs: 10_000 }); t.after(() => fixture.close());
  const { store } = fixture;
  let invocations = 0;
  const terminal = {
    name: "terminal", description: "fake sandbox", parameters: {},
    async run() { return { ok: true, stdout: "terminal ran", stderr: "" }; }
  };
  const execute = createSwarmExecutor({
    tools: [terminal], executorId, privateKeyPem, workspaceLifecycle: store,
    runAgent: async (_agent, _prompt, tools, options) => {
      invocations += 1;
      await tools[0].run({ command: "echo verified" }, { agent: options.agentName, signal: options.signal });
      return "Debugger reproduced and diagnosed the workspace task correctly.";
    }
  });
  const first = await execute({ jobId: "job-executor", tenant: "tenant-executor", role: "debugger", objective: "Reproduce the defect." });
  assert.equal(first.status, 200);
  assert.equal(first.body.evidence.lifecycle_state, "completed");
  const row = store.get({ tenant: "tenant-executor", jobId: "job-executor" });
  assert.equal(row.status, "completed");
  assert.equal(row.evidenceSignature, first.body.evidence_signature);
  assert.equal(row.evidenceDigest, first.body.evidence_digest);
  assert.equal(verify(null, Buffer.from(canonicalJson(row.evidence)), publicKey, Buffer.from(row.evidenceSignature, "base64")), true);
  const repeated = await execute({ jobId: "job-executor", tenant: "tenant-executor", role: "debugger", objective: "Do not reuse the prior sandbox." });
  assert.equal(repeated.status, 409);
  assert.equal(invocations, 1);
});
