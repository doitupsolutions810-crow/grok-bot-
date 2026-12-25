import test from "node:test";
import assert from "node:assert/strict";
import { comfyUiProbeTimeout } from "../../src/boot/preinstall.js";

test("ComfyUI stays optional and has a short default readiness deadline", () => {
  assert.equal(comfyUiProbeTimeout(true, undefined), 10_000);
  assert.equal(comfyUiProbeTimeout(false, undefined), 4_000);
});

test("COMFYUI_READY_TIMEOUT_MS can extend the deadline for the full profile", () => {
  assert.equal(comfyUiProbeTimeout(true, "120000"), 120_000);
  assert.equal(comfyUiProbeTimeout(false, "30000"), 30_000);
});

test("ComfyUI readiness timeout rejects invalid values and clamps extreme values", () => {
  assert.equal(comfyUiProbeTimeout(true, "not-a-number"), 10_000);
  assert.equal(comfyUiProbeTimeout(false, "-1"), 4_000);
  assert.equal(comfyUiProbeTimeout(true, "999999"), 180_000);
});
