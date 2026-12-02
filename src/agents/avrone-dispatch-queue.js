import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { validateAvroneDispatchRequest } from "./avrone-dispatch.js";

const TERMINAL = new Set(["completed", "failed", "canceled"]);
const MAX_JSON_BYTES = 32_000;
const iso = ms => new Date(ms).toISOString();

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}

function json(value) {
  return value == null ? null : JSON.parse(value);
}

function publicJob(row) {
  if (!row) return null;
  return {
    task_id: row.task_id,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
    attempts: row.attempts,
    cancel_requested: Boolean(row.cancel_requested),
    result: json(row.result_json),
    error: json(row.error_json)
  };
}

export function createAvroneDispatchQueue({
  filename,
  maxOutstanding = Number(process.env.AVRONE_I2_DISPATCH_MAX_OUTSTANDING || 100),
  retentionMs = Math.max(1, Math.min(30, Number(process.env.AVRONE_I2_JOB_RETENTION_DAYS || 7))) * 24 * 60 * 60 * 1000,
  now = () => Date.now()
} = {}) {
  if (!filename) throw new TypeError("a durable SQLite queue filename is required");
  const outstandingLimit = Number.isFinite(Number(maxOutstanding)) ? Math.max(1, Math.min(1000, Math.floor(Number(maxOutstanding)))) : 100;
  mkdirSync(dirname(filename), { recursive: true });
  const db = new Database(filename);
  if (process.platform !== "win32") chmodSync(filename, 0o600);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS avrone_i2_jobs (
      task_id TEXT PRIMARY KEY,
      request_json TEXT NOT NULL,
      request_sha256 TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','canceled')),
      created_at TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until_ms INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      available_at_ms INTEGER NOT NULL DEFAULT 0,
      result_json TEXT,
      error_json TEXT
    );
    CREATE INDEX IF NOT EXISTS avrone_i2_jobs_queue_idx
      ON avrone_i2_jobs(status, created_at_ms);
    CREATE INDEX IF NOT EXISTS avrone_i2_jobs_retention_idx
      ON avrone_i2_jobs(status, updated_at_ms);
  `);

  const columns = db.pragma("table_info(avrone_i2_jobs)");
  if (!columns.some(column => column.name === "available_at_ms"))
    db.exec("ALTER TABLE avrone_i2_jobs ADD COLUMN available_at_ms INTEGER NOT NULL DEFAULT 0");

  const select = db.prepare("SELECT * FROM avrone_i2_jobs WHERE task_id = ?");
  const clean = db.prepare(
    "DELETE FROM avrone_i2_jobs WHERE status IN ('completed','failed','canceled') AND updated_at_ms < ?"
  );
  const enqueueTx = db.transaction((request, requestJson, digest, at, atMs) => {
    clean.run(atMs - retentionMs);
    const existing = select.get(request.task_id);
    if (existing) {
      if (existing.request_sha256 !== digest) return { conflict: true, job: publicJob(existing) };
      return { duplicate: true, job: publicJob(existing) };
    }
    const outstanding = db.prepare(
      "SELECT COUNT(*) AS count FROM avrone_i2_jobs WHERE status IN ('queued','running')"
    ).get().count;
    if (outstanding >= outstandingLimit) return { busy: true };
    db.prepare(`
      INSERT INTO avrone_i2_jobs (
        task_id, request_json, request_sha256, status,
        created_at, created_at_ms, updated_at, updated_at_ms
      ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)
    `).run(request.task_id, requestJson, digest, at, atMs, at, atMs);
    return { created: true, job: publicJob(select.get(request.task_id)) };
  });

  const claimTx = db.transaction((workerId, at, atMs, leaseMs) => {
    const row = db.prepare(`
      SELECT task_id FROM avrone_i2_jobs
      WHERE status = 'queued' AND cancel_requested = 0 AND available_at_ms <= ?
      ORDER BY created_at_ms ASC, task_id ASC LIMIT 1
    `).get(atMs);
    if (!row) return null;
    db.prepare(`
      UPDATE avrone_i2_jobs
      SET status = 'running', attempts = attempts + 1,
          lease_owner = ?, lease_until_ms = ?,
          started_at = COALESCE(started_at, ?),
          updated_at = ?, updated_at_ms = ?
      WHERE task_id = ? AND status = 'queued'
    `).run(workerId, atMs + leaseMs, at, at, atMs, row.task_id);
    const claimed = select.get(row.task_id);
    return { ...publicJob(claimed), request: JSON.parse(claimed.request_json) };
  });

  function enqueue(request) {
    const errors = validateAvroneDispatchRequest(request);
    if (errors.length) return { status: 400, errors };
    const requestJson = JSON.stringify(stable(request));
    if (Buffer.byteLength(requestJson) > MAX_JSON_BYTES) return { status: 413, error: "dispatch request exceeds queue storage limit" };
    const atMs = now();
    const digest = createHash("sha256").update(requestJson).digest("hex");
    const out = enqueueTx.immediate(request, requestJson, digest, iso(atMs), atMs);
    if (out.conflict) return { status: 409, error: "task_id already exists with a different request", job: out.job };
    if (out.busy) return { status: 429, error: "durable research queue is full" };
    return { status: 202, created: Boolean(out.created), job: out.job };
  }

  function claim(workerId, leaseMs = 45_000) {
    const atMs = now();
    return claimTx.immediate(workerId, iso(atMs), atMs, Math.max(5_000, leaseMs));
  }

  function heartbeat(taskId, workerId, leaseMs = 45_000) {
    const atMs = now();
    const result = db.prepare(`
      UPDATE avrone_i2_jobs SET lease_until_ms = ?, updated_at = ?, updated_at_ms = ?
      WHERE task_id = ? AND status = 'running' AND lease_owner = ? AND cancel_requested = 0
    `).run(atMs + Math.max(5_000, leaseMs), iso(atMs), atMs, taskId, workerId);
    return result.changes === 1;
  }

  function complete(taskId, workerId, result) {
    const atMs = now();
    const resultJson = JSON.stringify(result);
    if (Buffer.byteLength(resultJson) > 200_000) throw new Error("dispatch result exceeds queue storage limit");
    const completeTx = db.transaction(() => {
      const row = select.get(taskId);
      if (!row || row.status !== "running" || row.lease_owner !== workerId) return false;
      if (row.cancel_requested) {
        db.prepare(`
          UPDATE avrone_i2_jobs SET status = 'canceled', completed_at = ?,
            updated_at = ?, updated_at_ms = ?, lease_owner = NULL, lease_until_ms = NULL
          WHERE task_id = ? AND status = 'running' AND lease_owner = ?
        `).run(iso(atMs), iso(atMs), atMs, taskId, workerId);
        return false;
      }
      return db.prepare(`
        UPDATE avrone_i2_jobs SET status = 'completed', result_json = ?,
          error_json = NULL, completed_at = ?, updated_at = ?, updated_at_ms = ?,
          lease_owner = NULL, lease_until_ms = NULL
        WHERE task_id = ? AND status = 'running' AND lease_owner = ? AND cancel_requested = 0
      `).run(resultJson, iso(atMs), iso(atMs), atMs, taskId, workerId).changes === 1;
    });
    return completeTx.immediate();
  }

  function fail(taskId, workerId, error) {
    const atMs = now();
    const errorJson = JSON.stringify({
      code: String(error?.code || "DISPATCH_FAILED").slice(0, 80),
      message: String(error?.message || error || "dispatch failed").slice(0, 500)
    });
    return db.prepare(`
      UPDATE avrone_i2_jobs SET status = CASE WHEN cancel_requested = 1 THEN 'canceled' ELSE 'failed' END,
        error_json = ?, completed_at = ?, updated_at = ?, updated_at_ms = ?,
        lease_owner = NULL, lease_until_ms = NULL
      WHERE task_id = ? AND status = 'running' AND lease_owner = ?
    `).run(errorJson, iso(atMs), iso(atMs), atMs, taskId, workerId).changes === 1;
  }

  function retry(taskId, workerId, delayMs = 1000, maxAttempts = 5) {
    const row = select.get(taskId);
    if (!row || row.status !== "running" || row.lease_owner !== workerId) return false;
    if (row.attempts >= maxAttempts) {
      return fail(taskId, workerId, { code: "DISPATCH_BUSY_RETRIES_EXHAUSTED", message: "dispatch remained busy after bounded retries" });
    }
    const atMs = now();
    return db.prepare(`
      UPDATE avrone_i2_jobs SET status = 'queued', available_at_ms = ?,
        updated_at = ?, updated_at_ms = ?, lease_owner = NULL, lease_until_ms = NULL
      WHERE task_id = ? AND status = 'running' AND lease_owner = ?
    `).run(atMs + Math.max(250, Math.min(10_000, delayMs)), iso(atMs), atMs, taskId, workerId).changes === 1;
  }

  function requestCancel(taskId) {
    const atMs = now();
    const row = select.get(taskId);
    if (!row) return { status: 404, error: "no such dispatch job" };
    if (TERMINAL.has(row.status)) return { status: 200, job: publicJob(row), already_terminal: true };
    if (row.status === "queued") {
      db.prepare(`
        UPDATE avrone_i2_jobs SET status = 'canceled', cancel_requested = 1,
          completed_at = ?, updated_at = ?, updated_at_ms = ?
        WHERE task_id = ? AND status = 'queued'
      `).run(iso(atMs), iso(atMs), atMs, taskId);
    } else {
      db.prepare(`
        UPDATE avrone_i2_jobs SET cancel_requested = 1, updated_at = ?, updated_at_ms = ?
        WHERE task_id = ? AND status = 'running'
      `).run(iso(atMs), atMs, taskId);
    }
    return { status: 202, job: publicJob(select.get(taskId)) };
  }

  function canceled(taskId, workerId) {
    const atMs = now();
    return db.prepare(`
      UPDATE avrone_i2_jobs SET status = 'canceled', completed_at = ?,
        updated_at = ?, updated_at_ms = ?, lease_owner = NULL, lease_until_ms = NULL
      WHERE task_id = ? AND status = 'running' AND lease_owner = ?
    `).run(iso(atMs), iso(atMs), atMs, taskId, workerId).changes === 1;
  }

  function release(taskId, workerId, delayMs = 0) {
    const atMs = now();
    const availableAt = atMs + Math.max(0, Math.min(10_000, Number(delayMs) || 0));
    return db.prepare(`
      UPDATE avrone_i2_jobs
      SET status = CASE WHEN cancel_requested = 1 THEN 'canceled' ELSE 'queued' END,
          completed_at = CASE WHEN cancel_requested = 1 THEN ? ELSE NULL END,
          available_at_ms = CASE WHEN cancel_requested = 1 THEN available_at_ms ELSE ? END,
          updated_at = ?, updated_at_ms = ?, lease_owner = NULL, lease_until_ms = NULL
      WHERE task_id = ? AND status = 'running' AND lease_owner = ?
    `).run(iso(atMs), availableAt, iso(atMs), atMs, taskId, workerId).changes === 1;
  }

  function recoverExpired(excludeWorkerId = null) {
    const atMs = now();
    const tx = db.transaction(() => {
      const canceledRows = db.prepare(`
        UPDATE avrone_i2_jobs SET status = 'canceled', completed_at = ?,
          updated_at = ?, updated_at_ms = ?, lease_owner = NULL, lease_until_ms = NULL
        WHERE status = 'running' AND lease_until_ms < ? AND cancel_requested = 1
          AND (? IS NULL OR lease_owner <> ?)
      `).run(iso(atMs), iso(atMs), atMs, atMs, excludeWorkerId, excludeWorkerId);
      const requeuedRows = db.prepare(`
        UPDATE avrone_i2_jobs SET status = 'queued', lease_owner = NULL,
          lease_until_ms = NULL, updated_at = ?, updated_at_ms = ?
        WHERE status = 'running' AND lease_until_ms < ? AND cancel_requested = 0
          AND (? IS NULL OR lease_owner <> ?)
      `).run(iso(atMs), atMs, atMs, excludeWorkerId, excludeWorkerId);
      return { canceled: canceledRows.changes, requeued: requeuedRows.changes };
    });
    return tx();
  }

  function get(taskId) { return publicJob(select.get(taskId)); }
  function prune() { return clean.run(now() - retentionMs).changes; }
  function stats() {
    const rows = db.prepare("SELECT status, COUNT(*) AS count FROM avrone_i2_jobs GROUP BY status").all();
    const counts = Object.fromEntries(["queued", "running", "completed", "failed", "canceled"].map(status => [status, 0]));
    for (const row of rows) counts[row.status] = row.count;
    return {
      queue: counts,
      active: counts.running,
      outstanding: counts.queued + counts.running,
      retention_days: retentionMs / 86_400_000,
      max_outstanding: outstandingLimit
    };
  }

  return {
    enqueue, claim, heartbeat, complete, fail, retry, requestCancel, canceled, release,
    recoverExpired, get, prune, stats, close: () => db.close()
  };
}

export function createAvroneDispatchQueueRunner({
  queue, dispatch, token = () => process.env.AVRONE_I2_DISPATCH_TOKEN || "",
  concurrency = 2, leaseMs = 45_000, pollIntervalMs = 250,
  workerId = "avrone-i2-" + randomUUID()
} = {}) {
  if (!queue || typeof queue.claim !== "function" || !dispatch || typeof dispatch.execute !== "function") {
    throw new TypeError("queue and dispatch service are required");
  }
  const limit = Math.max(1, Math.min(8, Math.floor(concurrency) || 1));
  const running = new Map();
  const shuttingDown = new Set();
  let timer = null;
  let pumping = false;
  let closed = false;

  async function run(job, controller) {
    const heartbeatTimer = setInterval(() => {
      if (closed) return;
      if (!queue.heartbeat(job.task_id, workerId, leaseMs)) controller.abort(new Error("dispatch lease lost or cancellation requested"));
    }, Math.max(1000, Math.floor(leaseMs / 3)));
    heartbeatTimer.unref?.();
    try {
      const presentedToken = typeof token === "function" ? token() : token;
      const result = await dispatch.execute(job.request, presentedToken, { signal: controller.signal });
      if (shuttingDown.has(job.task_id)) {
        queue.release(job.task_id, workerId);
        return;
      }
      if (result.status === 200) queue.complete(job.task_id, workerId, result.body);
      else if (result.status === 499 || controller.signal.aborted) queue.canceled(job.task_id, workerId);
      else if (result.status === 429 || result.body?.code === "DISPATCH_BUSY") queue.retry(job.task_id, workerId, 1000);
      else queue.fail(job.task_id, workerId, { code: result.body?.code || "DISPATCH_FAILED", message: result.body?.error || "dispatch failed with HTTP " + result.status });
    } catch (error) {
      if (shuttingDown.has(job.task_id)) queue.release(job.task_id, workerId);
      else if (controller.signal.aborted || error?.name === "AbortError") queue.canceled(job.task_id, workerId);
      else queue.fail(job.task_id, workerId, error);
    } finally {
      clearInterval(heartbeatTimer);
      running.delete(job.task_id);
      shuttingDown.delete(job.task_id);
      void pump();
    }
  }

  async function pump() {
    if (pumping || closed) return;
    pumping = true;
    try {
      queue.recoverExpired(workerId);
      queue.prune?.();
      while (!closed && running.size < limit) {
        const job = queue.claim(workerId, leaseMs);
        if (!job) break;
        const controller = new AbortController();
        running.set(job.task_id, controller);
        void run(job, controller);
      }
    } finally { pumping = false; }
  }

  function start() {
    if (timer || closed) return;
    queue.recoverExpired();
    timer = setInterval(() => void pump(), Math.max(100, pollIntervalMs));
    timer.unref?.();
    void pump();
  }

  function cancel(taskId, presentedToken) {
    if (!dispatch.authorize?.(presentedToken)) return { status: 401, error: "unauthorized" };
    const result = queue.requestCancel(taskId);
    if (result.status === 404) return result;
    const controller = running.get(taskId);
    if (controller) controller.abort(new Error("canceled by caller"));
    return result;
  }

  async function close({ graceMs = 5000 } = {}) {
    closed = true;
    if (timer) clearInterval(timer);
    for (const [taskId, controller] of running) {
      shuttingDown.add(taskId);
      controller.abort(new Error("queue runner shutting down"));
    }
    const deadline = Date.now() + Math.max(0, Math.min(15_000, Number(graceMs) || 0));
    while (running.size && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 25));
    return { drained: running.size === 0, active: running.size };
  }

  return { start, pump, cancel, close, activeCount: () => running.size, workerId, concurrency: limit };
}
