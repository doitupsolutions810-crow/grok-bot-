import test from "node:test";
import assert from "node:assert/strict";
import { browserCDPEndpoint } from "../src/tools/browser.js";

test("browser CDP accepts an HTTP discovery base and normalizes a bare ws origin", () => {
  assert.equal(browserCDPEndpoint("http://browser:3000"), "http://browser:3000");
  assert.equal(browserCDPEndpoint("ws://browser:3000"), "http://browser:3000");
  assert.equal(browserCDPEndpoint("wss://browser.example:3443"), "https://browser.example:3443");
});

test("browser CDP preserves full DevTools WebSocket endpoints", () => {
  const endpoint = "ws://browser:3000/devtools/browser/abc123";
  assert.equal(browserCDPEndpoint(endpoint), endpoint);
});

test("browser CDP rejects empty and unsupported endpoint protocols", () => {
  assert.throws(() => browserCDPEndpoint(""), /configured/);
  assert.throws(() => browserCDPEndpoint("file:///tmp/chrome"), /HTTP\(S\)/);
});
