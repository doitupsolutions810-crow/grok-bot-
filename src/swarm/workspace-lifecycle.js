import Database from "better-sqlite3";
import {
  createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify
} from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canonicalJson } from "./executor.js";

const FINAL_STATES = new Set(["completed", "failed", "cancelled"]);
const WORKSPACE_AGENT = /^swarm-[a-f0-9]{32}$/;
const JOB_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const TENANT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ROLES = new Set(["debugger", "coder", "tester", "governance"]);
const digest = value => createHash("sha256").update(String(value), "utf8").digest("hex");
const asIso = value => new Date(value).toISOString();

export class WorkspaceConflictError extends Error {
  constructor(message) { super(message); this.name = "WorkspaceConflictError"; }
}

export class WorkspaceLifecycle {
  constructor({
    dbPath = "/app/data/swarm-workspaces.sqlite3",
    retentionMs = 7 * 24 * 60 * 60 * 1000,
    cleanupLeaseMs = 60_000,
    staleInstanceMs = 120_000,
    now = () => Date.now(),
    instanceId = randomUUID(),
    executorId = "spiffe://prod/agent/grok-bot",
    privateKeyPem = ""
  } = {}) {
    if (!isAbsolute(dbPath)) throw new TypeError("workspace lifecycle database path must be absolute");
    if (!Number.isSafeInteger(retentionMs) || retentionMs < 0) throw new TypeError("retentionMs must be a non-negative safe integer");
    if (!Number.isSafeInteger(cleanupLeaseMs) || cleanupLeaseMs < 1000) throw new TypeError("cleanupLeaseMs must be at least 1000ms");
    if (!Number.isSafeInteger(staleInstanceMs) || staleInstanceMs < 30_000) throw new TypeError("staleInstanceMs must be at least 30000ms");
    if (typeof instanceId !== "string" || !/^[A-Za-z0-9-]{8,128}$/.test(instanceId)) throw new TypeError("instanceId is invalid");
    if (typeof executorId !== "string" || !executorId.trim()) throw new TypeError("executorId is required");
    if (typeof privateKeyPem !== "string" || !privateKeyPem.includes("BEGIN PRIVATE KEY")) {
      throw new TypeError("workspace lifecycle requires the Ed25519 executor private key");
    }
    this.dbPath = resolve(dbPath);
    this.retentionMs = retentionMs;
    this.cleanupLeaseMs = cleanupLeaseMs;
    this.staleInstanceMs = staleInstanceMs;
    this.now = now;
    this.instanceId = instanceId;
    this.executorId = executorId;
    this.privateKey = createPrivateKey(privateKeyPem);
    if (this.privateKey.asymmetricKeyType !== "ed25519") throw new TypeError("workspace recovery signing key must be Ed25519");
    this.publicKey = createPublicKey(this.privateKey);

    const parent = dirname(this.dbPath);
    // Walk from the filesystem root. Never let recursive mkdir follow a known
    // symlink and create a child outside the requested private data path.
    let current = "/";
    for (const component of parent.split("/").filter(Boolean)) {
      current = join(current, component);
      let info;
      try {
        info = lstatSync(current);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        try {
          mkdirSync(current, { mode: 0o700 });
        } catch (createError) {
          if (createError?.code !== "EEXIST") throw createError;
        }
        info = lstatSync(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error("workspace lifecycle database path may not contain symlinks or non-directories");
      }
    }

    // Set a private process umask before SQLite can create WAL/SHM sidecars.
    // Pre-create the database itself with O_EXCL + O_NOFOLLOW so there is no
    // permissive file window between sqlite open and a later chmod.
    process.umask(0o077);
    const createFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR
      | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_CLOEXEC || 0);
    let fd;
    try {
      fd = openSync(this.dbPath, createFlags, 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = lstatSync(this.dbPath);
      if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
        throw new Error("workspace lifecycle database must be a regular single-link file");
      }
      if (typeof process.getuid === "function" && existing.uid !== process.getuid()) {
        throw new Error("workspace lifecycle database must be owned by the service process");
      }
      chmodSync(this.dbPath, 0o600);
    }
    if (fd !== undefined) {
      try {
        const created = lstatSync(this.dbPath);
        if (!created.isFile() || created.isSymbolicLink() || created.nlink !== 1
            || (typeof process.getuid === "function" && created.uid !== process.getuid())
            || (created.mode & 0o777) !== 0o600) {
          throw new Error("workspace lifecycle database was not created as a private single-link file");
        }
      } finally {
        closeSync(fd);
      }
    }
    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    chmodSync(this.dbPath, 0o600);
    this.ensureSchema();
    this.heartbeat();
  }

  ensureSchema() {
    this.db.exec([
      "CREATE TABLE IF NOT EXISTS workspace_instances (instance_id TEXT PRIMARY KEY, last_seen_at INTEGER NOT NULL);",
      "CREATE TABLE IF NOT EXISTS workspace_jobs (",
      " job_key TEXT PRIMARY KEY, job_id TEXT NOT NULL, tenant_digest TEXT NOT NULL,",
      " workspace_agent TEXT NOT NULL UNIQUE, role TEXT NOT NULL, run_id TEXT NOT NULL,",
      " owner_instance_id TEXT NOT NULL,",
      " status TEXT NOT NULL CHECK(status IN ('active','completed','failed','cancelled','expired')),",
      " created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER,",
      " evidence_json TEXT, evidence_signature TEXT, evidence_digest TEXT, accepted_at INTEGER,",
      " cleanup_owner TEXT, cleanup_lease_until INTEGER, cleanup_attempts INTEGER NOT NULL DEFAULT 0,",
      " cleanup_error TEXT, cleaned_at INTEGER",
      ");",
      "CREATE INDEX IF NOT EXISTS workspace_jobs_retention ON workspace_jobs(status, accepted_at, expires_at, cleanup_lease_until);",
      "CREATE INDEX IF NOT EXISTS workspace_jobs_owner ON workspace_jobs(owner_instance_id, status);",
      "CREATE TRIGGER IF NOT EXISTS workspace_evidence_immutable",
      " BEFORE UPDATE OF evidence_json, evidence_signature, evidence_digest ON workspace_jobs",
      " WHEN OLD.evidence_json IS NOT NULL AND (",
      "  NEW.evidence_json IS NOT OLD.evidence_json OR",
      "  NEW.evidence_signature IS NOT OLD.evidence_signature OR",
      "  NEW.evidence_digest IS NOT OLD.evidence_digest",
      " ) BEGIN SELECT RAISE(ABORT, 'signed workspace evidence is immutable'); END;"
    ].join("\n"));
  }

  heartbeat() {
    const now = this.now();
    this.db.prepare(
      "INSERT INTO workspace_instances(instance_id,last_seen_at) VALUES(?,?) " +
      "ON CONFLICT(instance_id) DO UPDATE SET last_seen_at=excluded.last_seen_at"
    ).run(this.instanceId, now);
    return now;
  }

  startHeartbeat(intervalMs = 20_000) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) throw new TypeError("heartbeat interval must be at least 1000ms");
    if (this.heartbeatTimer) return this.heartbeatTimer;
    this.heartbeatTimer = setInterval(() => {
      try { this.heartbeat(); } catch (error) {
        process.emitWarning("workspace lifecycle heartbeat failed: " + String(error?.message || error));
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.();
    return this.heartbeatTimer;
  }

  identity(tenant, jobId) {
    if (typeof tenant !== "string" || !TENANT_ID.test(tenant)) throw new TypeError("invalid tenant");
    if (typeof jobId !== "string" || !JOB_ID.test(jobId)) throw new TypeError("invalid jobId");
    return { jobKey: digest(tenant + "\0" + jobId), tenantDigest: "sha256:" + digest(tenant) };
  }

  begin({ tenant, jobId, role, runId, workspaceAgent }) {
    const identity = this.identity(tenant, jobId);
    if (!WORKSPACE_AGENT.test(workspaceAgent || "")) throw new TypeError("workspaceAgent must be a generated swarm workspace id");
    if (!ROLES.has(role)) throw new TypeError("invalid workspace role");
    if (typeof runId !== "string" || !/^[A-Za-z0-9-]{8,128}$/.test(runId)) throw new TypeError("invalid runId");
    const now = this.now();
    const transaction = this.db.transaction(() => {
      const existing = this.db.prepare("SELECT status FROM workspace_jobs WHERE job_key=?").get(identity.jobKey);
      if (existing) throw new WorkspaceConflictError("job identity has already been used; workspace reuse is prohibited");
      this.db.prepare(
        "INSERT INTO workspace_jobs(job_key,job_id,tenant_digest,workspace_agent,role,run_id,owner_instance_id,status,created_at,updated_at) " +
        "VALUES(?,?,?,?,?,?,?,'active',?,?)"
      ).run(identity.jobKey, jobId, identity.tenantDigest, workspaceAgent, role, runId, this.instanceId, now, now);
    });
    transaction.immediate();
    this.heartbeat();
    return { jobKey: identity.jobKey, workspaceAgent, status: "active" };
  }

  finish({ tenant, jobId, status, evidence, evidenceSignature }) {
    const identity = this.identity(tenant, jobId);
    if (!FINAL_STATES.has(status)) throw new TypeError("final workspace status must be completed, failed, or cancelled");
    const row = this.db.prepare("SELECT * FROM workspace_jobs WHERE job_key=?").get(identity.jobKey);
    if (!row || row.status !== "active" || row.evidence_json !== null) {
      throw new WorkspaceConflictError("workspace is not active or evidence has already been recorded");
    }
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)
        || evidence.job_id !== jobId || evidence.tenant_digest !== identity.tenantDigest
        || evidence.lifecycle_state !== status || evidence.run_id !== row.run_id
        || evidence.role !== row.role || evidence.executor !== this.executorId) {
      throw new TypeError("signed evidence identity, run, role, executor or lifecycle state does not match workspace");
    }
    if (typeof evidenceSignature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(evidenceSignature)) {
      throw new TypeError("Ed25519 evidence signature is malformed");
    }
    const json = canonicalJson(evidence);
    if (Buffer.byteLength(json, "utf8") > 512 * 1024) throw new TypeError("signed evidence manifest exceeds 512KB");
    const signatureBytes = Buffer.from(evidenceSignature, "base64");
    if (!verify(null, Buffer.from(json, "utf8"), this.publicKey, signatureBytes)) {
      throw new TypeError("signed evidence signature failed Ed25519 verification");
    }
    const now = this.now();
    const evidenceDigest = "sha256:" + digest(json);
    const update = this.db.prepare(
      "UPDATE workspace_jobs SET status=?,updated_at=?,expires_at=?,evidence_json=?,evidence_signature=?,evidence_digest=? " +
      "WHERE job_key=? AND status='active' AND evidence_json IS NULL AND run_id=? AND role=?"
    ).run(status, now, now + this.retentionMs, json, evidenceSignature, evidenceDigest,
      identity.jobKey, row.run_id, row.role);
    if (update.changes !== 1) throw new WorkspaceConflictError("workspace changed while signed evidence was being persisted");
    this.heartbeat();
    return { jobKey: identity.jobKey, status, evidenceDigest, expiresAt: now + this.retentionMs };
  }

  acknowledge({ tenant, jobId, evidenceSignature, evidenceDigest }) {
    const identity = this.identity(tenant, jobId);
    if (typeof evidenceSignature !== "string" || typeof evidenceDigest !== "string") {
      throw new TypeError("evidence signature and digest are required");
    }
    const row = this.db.prepare(
      "SELECT status,evidence_signature,evidence_digest,accepted_at FROM workspace_jobs WHERE job_key=?"
    ).get(identity.jobKey);
    if (!row) throw new WorkspaceConflictError("workspace job not found");
    if (!FINAL_STATES.has(row.status) || !row.evidence_signature || !row.evidence_digest) {
      throw new WorkspaceConflictError("signed terminal evidence is not available for coordinator acceptance");
    }
    if (row.evidence_signature !== evidenceSignature || row.evidence_digest !== evidenceDigest) {
      throw new WorkspaceConflictError("coordinator receipt does not match the stored signed evidence");
    }
    if (row.accepted_at !== null) return { accepted: true, acceptedAt: row.accepted_at, idempotent: true };
    const acceptedAt = this.now();
    const update = this.db.prepare(
      "UPDATE workspace_jobs SET accepted_at=?,updated_at=? WHERE job_key=? AND accepted_at IS NULL " +
      "AND evidence_signature=? AND evidence_digest=? AND status IN ('completed','failed','cancelled')"
    ).run(acceptedAt, acceptedAt, identity.jobKey, evidenceSignature, evidenceDigest);
    if (update.changes !== 1) throw new WorkspaceConflictError("workspace acceptance receipt lost a concurrent update");
    this.heartbeat();
    return { accepted: true, acceptedAt, idempotent: false };
  }

  recoverInterrupted() {
    const now = this.now();
    const staleBefore = now - this.staleInstanceMs;
    const staleRows = this.db.prepare(
      "SELECT j.* FROM workspace_jobs j LEFT JOIN workspace_instances i ON i.instance_id=j.owner_instance_id " +
      "WHERE j.status='active' AND j.evidence_json IS NULL AND j.owner_instance_id<>? " +
      "AND (i.last_seen_at IS NULL OR i.last_seen_at<?) ORDER BY j.created_at ASC"
    ).all(this.instanceId, staleBefore);
    let recovered = 0;
    const transaction = this.db.transaction(() => {
      for (const row of staleRows) {
        const unsigned = {
          schema: "grokbot.swarm-evidence/v1",
          job_id: row.job_id,
          tenant_digest: row.tenant_digest,
          role: row.role,
          executor: this.executorId,
          run_id: row.run_id,
          status: "failed",
          lifecycle_state: "failed",
          started_at: asIso(row.created_at),
          completed_at: asIso(now),
          answer_digest: "sha256:" + digest("executor restarted before a terminal result was persisted"),
          tool_results: [],
          report: {
            interrupted: true,
            reason: "the owning executor instance stopped heartbeating before the job completed",
            artifacts: []
          }
        };
        const json = canonicalJson(unsigned);
        const signature = sign(null, Buffer.from(json, "utf8"), this.privateKey).toString("base64");
        const update = this.db.prepare(
          "UPDATE workspace_jobs SET status='failed',updated_at=?,expires_at=?,evidence_json=?,evidence_signature=?,evidence_digest=? " +
          "WHERE job_key=? AND status='active' AND evidence_json IS NULL"
        ).run(now, now + this.retentionMs, json, signature, "sha256:" + digest(json), row.job_key);
        recovered += update.changes;
      }
    });
    transaction.immediate();
    this.heartbeat();
    return { recovered };
  }

  claimExpired(limit = 20) {
    limit = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 20));
    const now = this.now();
    const owner = this.instanceId + ":" + randomUUID();
    const transaction = this.db.transaction(() => {
      const rows = this.db.prepare(
        "SELECT job_key,workspace_agent,status,expires_at FROM workspace_jobs " +
        "WHERE status IN ('completed','failed','cancelled') AND accepted_at IS NOT NULL " +
        "AND evidence_json IS NOT NULL AND expires_at IS NOT NULL AND expires_at<=? " +
        "AND (cleanup_lease_until IS NULL OR cleanup_lease_until<=?) ORDER BY expires_at ASC LIMIT ?"
      ).all(now, now, limit);
      const claimed = [];
      const update = this.db.prepare(
        "UPDATE workspace_jobs SET cleanup_owner=?,cleanup_lease_until=?,cleanup_attempts=cleanup_attempts+1,updated_at=? " +
        "WHERE job_key=? AND status IN ('completed','failed','cancelled') AND accepted_at IS NOT NULL " +
        "AND expires_at<=? AND (cleanup_lease_until IS NULL OR cleanup_lease_until<=?)"
      );
      for (const row of rows) {
        const result = update.run(owner, now + this.cleanupLeaseMs, now, row.job_key, now, now);
        if (result.changes === 1) claimed.push({ ...row, cleanupOwner: owner });
      }
      return claimed;
    });
    return transaction.immediate();
  }

  async cleanupEligible(cleanupWorkspace, { limit = 20 } = {}) {
    if (typeof cleanupWorkspace !== "function") throw new TypeError("cleanupWorkspace callback is required");
    const claimed = this.claimExpired(limit);
    const result = { claimed: claimed.length, expired: [], failed: [] };
    for (const item of claimed) {
      try {
        const outcome = await cleanupWorkspace(item.workspace_agent);
        if (outcome === false || outcome?.ok === false) {
          throw new Error(outcome?.error || "sandbox workspace cleanup was not confirmed");
        }
        const now = this.now();
        const update = this.db.prepare(
          "UPDATE workspace_jobs SET status='expired',cleaned_at=?,updated_at=?,cleanup_owner=NULL," +
          "cleanup_lease_until=NULL,cleanup_error=NULL WHERE job_key=? AND cleanup_owner=? " +
          "AND status IN ('completed','failed','cancelled') AND accepted_at IS NOT NULL"
        ).run(now, now, item.job_key, item.cleanupOwner);
        if (update.changes === 1) result.expired.push(item.job_key);
      } catch (error) {
        const message = String(error?.message || error).replace(/[\r\n\0]/g, " ").slice(0, 1000);
        this.db.prepare(
          "UPDATE workspace_jobs SET cleanup_owner=NULL,cleanup_lease_until=NULL,cleanup_error=?,updated_at=? " +
          "WHERE job_key=? AND cleanup_owner=?"
        ).run(message, this.now(), item.job_key, item.cleanupOwner);
        result.failed.push({ jobKey: item.job_key, error: message });
      }
    }
    this.heartbeat();
    return result;
  }

  get({ tenant, jobId }) {
    const identity = this.identity(tenant, jobId);
    const row = this.db.prepare("SELECT * FROM workspace_jobs WHERE job_key=?").get(identity.jobKey);
    if (!row) return null;
    return {
      jobId: row.job_id, tenantDigest: row.tenant_digest, workspaceAgent: row.workspace_agent,
      role: row.role, runId: row.run_id, status: row.status, createdAt: row.created_at,
      expiresAt: row.expires_at, acceptedAt: row.accepted_at,
      evidence: row.evidence_json ? JSON.parse(row.evidence_json) : null,
      evidenceSignature: row.evidence_signature, evidenceDigest: row.evidence_digest,
      cleanupAttempts: row.cleanup_attempts, cleanupError: row.cleanup_error, cleanedAt: row.cleaned_at
    };
  }

  close() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.db.close();
  }
}
