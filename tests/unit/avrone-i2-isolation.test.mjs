import test from "node:test";
import assert from "node:assert/strict";
import { getResearchExecutionStatus } from "../../src/agents/research-isolation.js";

test("default research execution is explicitly reported as host-process restricted, not a microVM", () => {
  const status = getResearchExecutionStatus({});
  assert.equal(status.ready, true);
  assert.equal(status.active_mode, "host-process-restricted");
  assert.equal(status.microvm_executor_integrated, false);
  assert.equal(status.production_ready, false);
  assert.match(status.reason, /not a per-task microVM/);
});

test("requesting microVM execution fails closed instead of falling back to host execution", () => {
  const status = getResearchExecutionStatus({ AVRONE_I2_EXECUTION_MODE: "microvm" });
  assert.equal(status.ready, false);
  assert.equal(status.active_mode, null);
  assert.equal(status.microvm_executor_integrated, false);
  assert.match(status.reason, /fail closed/);
});

test("unknown execution modes fail closed", () => {
  const status = getResearchExecutionStatus({ AVRONE_I2_EXECUTION_MODE: "docker-privileged" });
  assert.equal(status.ready, false);
});

test("Firecracker mode is enabled only after pinned host and guest preflight succeeds", () => {
  const env = { AVRONE_I2_EXECUTION_MODE: "firecracker" };
  const blocked = getResearchExecutionStatus(env);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.active_mode, null);
  assert.equal(blocked.microvm_executor_integrated, false);

  const integratedButBlocked = getResearchExecutionStatus(env, {
    ready: false,
    microvm_executor_integrated: true,
    code: "FIRECRACKER_KVM_REQUIRED",
    reason: "KVM is not available"
  });
  assert.equal(integratedButBlocked.ready, false);
  assert.equal(integratedButBlocked.active_mode, null);
  assert.equal(integratedButBlocked.microvm_executor_integrated, true);

  const ready = getResearchExecutionStatus(env, {
    ready: true,
    microvm_executor_integrated: true,
    uid: 10001,
    gid: 10001,
    version: "1.13.0",
    assets: {
      kernel: { sha256: "a".repeat(64) },
      rootfs: { sha256: "b".repeat(64) }
    },
    code: "FIRECRACKER_HOST_READY"
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.active_mode, "firecracker");
  assert.equal(ready.isolation_boundary, "firecracker-jailer-kvm-vsock-no-guest-network");
  assert.equal(ready.production_ready, false);
});
