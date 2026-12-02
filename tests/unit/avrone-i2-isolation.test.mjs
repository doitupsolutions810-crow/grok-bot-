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
