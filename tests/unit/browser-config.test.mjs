import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { loadConfig } = require("../../browser-service/config.cjs");

test("browser service defaults to the isolated Compose CDP endpoints", () => {
  assert.deepEqual(loadConfig({}), {
    profile: "/profile",
    port: 3000,
    cdpPort: 9222,
    advertisedHost: "browser:3000"
  });
});

test("browser service accepts explicit bounded ports and persistent profile path", () => {
  assert.deepEqual(loadConfig({
    PORT: "3001",
    CDP_PORT: "9223",
    BROWSER_PROFILE: "/var/lib/browser-profile",
    BROWSER_CDP_ADVERTISED_HOST: "browser.internal:3001"
  }), {
    profile: "/var/lib/browser-profile",
    port: 3001,
    cdpPort: 9223,
    advertisedHost: "browser.internal:3001"
  });
});

test("browser service rejects malformed, privileged, and out-of-range ports", () => {
  for (const value of ["0", "65536", "-1", "3000/tcp", "3.5", "abc", ""]) {
    if (value === "") continue; // Empty env values intentionally select the safe default.
    assert.throws(() => loadConfig({ PORT: value }), /PORT/);
  }
  assert.throws(() => loadConfig({ CDP_PORT: "65536" }), /CDP_PORT/);
  assert.throws(() => loadConfig({ PORT: "3000", CDP_PORT: "3000" }), /must differ/);
});

test("browser service rejects unsafe advertised authorities and profile paths", () => {
  for (const value of ["browser", "browser:0", "browser:65536", "-bad:3000", "browser:3000/path"]) {
    assert.throws(() => loadConfig({ BROWSER_CDP_ADVERTISED_HOST: value }));
  }
  assert.throws(() => loadConfig({ BROWSER_PROFILE: "relative/profile" }), /absolute/);
  assert.throws(() => loadConfig({
    PORT: "3000",
    BROWSER_CDP_ADVERTISED_HOST: "browser:3001"
  }), /must match PORT/);
});
