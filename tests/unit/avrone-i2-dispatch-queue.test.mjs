import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAvroneDispatchQueue,
  createAvroneDispatchQueueRunner
} from "../../src/agents/avrone-dispatch-queue.js";

const request = (taskId = "research-task-queue-001") => ({
  schema: "avrone-i2.grok-dispatch-request/v1",
  task_id: taskId,
  objective: "Collect public evidence for queue durability validation",
  allowed_domains: ["example.org"],
  max_results: 2,
  max_steps: 6,
  max_duration_seconds: 10
});

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "avrone-dispatch-queue-"));
  const filename = join(directory, "queue.sqlite");
  const queue = createAvroneDispatchQueue({ filename, ...options });
  t.after(() => {
    try { queue.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  });
  return { queue, filename };
}

test("durable queue enforces strict validation and idempotent task identity", t => {
  const { queue } = fixture(t);
  assert.equal(queue.enqueue(request()).status, 202);
  assert.equal(queue.enqueue(request()).created, false);
  assert.equal(queue.enqueue({
    max_duration_seconds: 10, max_steps: 6, max_results: 2,
    allowed_domains: ["example.org"], objective: "Collect public evidence for queue durability validation",
    task_id: "research-task-queue-001", schema: "avrone-i2.grok-dispatch-request/v1"
  }).created, false, "JSON property order does not create a second job");
  assert.equal(queue.enqueue(request("research-task-other")).status, 202);
  assert.equal(queue.enqueue({ ...request(), unexpected: "no" }).status, 400);
  assert.equal(queue.enqueue({ ...request(), objective: "different objective value" }).status, 409);
  const stats = queue.stats();
  assert.equal(stats.queue.queued, 2);
  assert.equal(stats.outstanding, 2);
});

test("queue is bounded and cancels work that has not started", t => {
  const { queue } = fixture(t, { maxOutstanding: 1 });
  assert.equal(queue.enqueue(request()).status, 202);
  assert.equal(queue.enqueue(request("research-task-overflow")).status, 429);
  const canceled = queue.requestCancel("research-task-queue-001");
  assert.equal(canceled.status, 202);
  assert.equal(canceled.job.status, "canceled");
  assert.equal(queue.stats().queue.queued, 0);
  assert.equal(queue.stats().queue.canceled, 1);
});

test("claims use leases and queued jobs recover after a worker lease expires", t => {
  let now = Date.parse("2026-12-02T12:00:00.000Z");
  const { queue } = fixture(t, { now: () => now });
  queue.enqueue(request());
  const claim = queue.claim("worker-one", 5_000);
  assert.equal(claim.status, "running");
  assert.equal(claim.request.task_id, "research-task-queue-001");
  assert.equal(claim.attempts, 1);
  assert.equal(queue.heartbeat(claim.task_id, "worker-one", 5_000), true);
  now += 6_000;
  assert.deepEqual(queue.recoverExpired("worker-one"), { canceled: 0, requeued: 0 }, "a live local worker must not reclaim its own lease");
  assert.deepEqual(queue.recoverExpired("replacement-worker"), { canceled: 0, requeued: 1 });
  assert.equal(queue.get(claim.task_id).status, "queued");
  const second = queue.claim("worker-two", 5_000);
  assert.equal(second.attempts, 2);
  assert.equal(queue.complete(second.task_id, "worker-two", { status: "completed", results: [] }), true);
  assert.equal(queue.get(second.task_id).status, "completed");
});

test("busy dispatch retries use backoff and stop after a bounded number of attempts", t => {
  let now = Date.parse("2026-12-02T12:00:00.000Z");
  const { queue } = fixture(t, { now: () => now });
  queue.enqueue(request());
  const first = queue.claim("worker-one");
  assert.equal(queue.retry(first.task_id, "worker-one", 250, 2), true);
  assert.equal(queue.claim("worker-two"), null, "retry must not be immediately hot-looped");
  now += 251;
  const second = queue.claim("worker-two");
  assert.equal(second.attempts, 2);
  assert.equal(queue.retry(second.task_id, "worker-two", 250, 2), true);
  assert.equal(queue.get(second.task_id).status, "failed");
  assert.equal(queue.get(second.task_id).error.code, "DISPATCH_BUSY_RETRIES_EXHAUSTED");
});

test("queue database is private and terminal records are pruned after retention", t => {
  let now = Date.parse("2026-12-02T12:00:00.000Z");
  const { queue, filename } = fixture(t, { now: () => now, retentionMs: 1000 });
  if (process.platform !== "win32")
    assert.equal(statSync(filename).mode & 0o777, 0o600);
  queue.enqueue(request());
  const claim = queue.claim("worker-one");
  queue.complete(claim.task_id, "worker-one", { schema: "fixture", results: [] });
  now += 1001;
  assert.equal(queue.prune(), 1);
  assert.equal(queue.get(claim.task_id), null);
});

test("completed queue state survives database close and reopen", t => {
  const { queue, filename } = fixture(t);
  queue.enqueue(request());
  const claim = queue.claim("worker-one");
  queue.complete(claim.task_id, "worker-one", { schema: "fixture", results: [{ content: "persisted" }] });
  queue.close();
  const reopened = createAvroneDispatchQueue({ filename });
  t.after(() => reopened.close());
  assert.equal(reopened.get(claim.task_id).status, "completed");
  assert.equal(reopened.get(claim.task_id).result.results[0].content, "persisted");
});

test("queue runner drains jobs and stores completed dispatch responses", async t => {
  const { queue } = fixture(t);
  const seen = [];
  const dispatch = {
    concurrencyLimit: 1,
    authorize: token => token === "secret",
    async execute(body, token, { signal }) {
      assert.equal(token, "secret");
      assert.equal(signal.aborted, false);
      seen.push(body.task_id);
      return {
        status: 200,
        body: {
          schema: "avrone-i2.grok-dispatch-response/v1",
          task_id: body.task_id,
          status: "completed",
          agent_id: "grok-researcher",
          started_at: new Date().toISOString(),
          completed_at: new Date().toISOString(),
          results: []
        }
      };
    }
  };
  const runner = createAvroneDispatchQueueRunner({ queue, dispatch, token: "secret", concurrency: 1, pollIntervalMs: 10 });
  t.after(() => runner.close());
  queue.enqueue(request());
  runner.start();
  for (let i = 0; i < 100 && queue.get("research-task-queue-001").status !== "completed"; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(queue.get("research-task-queue-001").status, "completed");
  assert.deepEqual(seen, ["research-task-queue-001"]);
});

test("queue runner authorizes cancellation and aborts in-flight work", async t => {
  const { queue } = fixture(t);
  let aborted = false;
  const dispatch = {
    concurrencyLimit: 1,
    authorize: token => token === "secret",
    async execute(_body, _token, { signal }) {
      return new Promise(resolve => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ status: 499, body: { code: "DISPATCH_CANCELED" } });
        }, { once: true });
      });
    }
  };
  const runner = createAvroneDispatchQueueRunner({ queue, dispatch, token: "secret", concurrency: 1, pollIntervalMs: 10 });
  t.after(() => runner.close());
  queue.enqueue(request());
  runner.start();
  for (let i = 0; i < 100 && queue.get("research-task-queue-001").status !== "running"; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runner.cancel("research-task-queue-001", "wrong").status, 401);
  assert.equal(runner.cancel("research-task-queue-001", "secret").status, 202);
  for (let i = 0; i < 100 && queue.get("research-task-queue-001").status !== "canceled"; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(aborted, true);
  assert.equal(queue.get("research-task-queue-001").status, "canceled");
});

test("graceful worker shutdown requeues an active job instead of canceling it", async t => {
  const { queue } = fixture(t);
  const dispatch = {
    concurrencyLimit: 1,
    authorize: token => token === "secret",
    async execute(_body, _token, { signal }) {
      return new Promise(resolve => {
        signal.addEventListener("abort", () => resolve({
          status: 499,
          body: { code: "DISPATCH_INTERRUPTED" }
        }), { once: true });
      });
    }
  };
  const runner = createAvroneDispatchQueueRunner({
    queue, dispatch, token: "secret", concurrency: 1, pollIntervalMs: 10
  });
  t.after(() => runner.close());
  queue.enqueue(request());
  runner.start();
  for (let i = 0; i < 100 && queue.get("research-task-queue-001").status !== "running"; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(queue.get("research-task-queue-001").status, "running");

  runner.close();
  for (let i = 0; i < 100 && queue.get("research-task-queue-001").status === "running"; i++)
    await new Promise(resolve => setTimeout(resolve, 10));

  const recovered = queue.get("research-task-queue-001");
  assert.equal(recovered.status, "queued");
  assert.equal(recovered.cancel_requested, false);
  assert.equal(recovered.completed_at, null);
  const secondClaim = queue.claim("replacement-worker");
  assert.equal(secondClaim.task_id, "research-task-queue-001");
  assert.equal(secondClaim.attempts, 2);
});
