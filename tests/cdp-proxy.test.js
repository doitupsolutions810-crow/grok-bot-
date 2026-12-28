import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createCdpProxy } = require("../browser-service/cdp-proxy.cjs");

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address());
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test("CDP proxy rewrites the browser WebSocket URL to its reachable authority", async () => {
  const upstream = http.createServer((req, res) => {
    assert.equal(req.url, "/json/version");
    assert.equal(req.headers["accept-encoding"], "identity");
    const body = JSON.stringify({
      Browser: "HeadlessChrome/test",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test-id"
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1",
    listenPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstreamAddress.port,
    advertisedHost: `browser.test:${upstreamAddress.port}`
  });
  try {
    const address = await proxy.listen();
    const response = await new Promise((resolve, reject) => {
      const request = http.get({ hostname: "127.0.0.1", port: address.port, path: "/json/version" }, resolve);
      request.once("error", reject);
    });
    assert.equal(response.statusCode, 200);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(payload.webSocketDebuggerUrl, `ws://browser.test:${upstreamAddress.port}/devtools/browser/test-id`);
    assert.equal(payload.Browser, "HeadlessChrome/test");
  } finally {
    await proxy.close();
    await close(upstream);
  }
});

test("CDP proxy accepts Playwright's trailing-slash version discovery request", async () => {
  let upstreamPath = null;
  const upstream = http.createServer((req, res) => {
    upstreamPath = req.url;
    const body = JSON.stringify({
      Browser: "HeadlessChrome/test",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/trailing-slash-test"
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1",
    listenPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstreamAddress.port
  });
  try {
    const address = await proxy.listen();
    const response = await new Promise((resolve, reject) => {
      const request = http.get({
        hostname: "127.0.0.1",
        port: address.port,
        path: "/json/version/"
      }, resolve);
      request.once("error", reject);
    });
    assert.equal(response.statusCode, 200);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(upstreamPath, "/json/version");
    assert.equal(payload.webSocketDebuggerUrl, `ws://browser:3000/devtools/browser/trailing-slash-test`);
  } finally {
    await proxy.close();
    await close(upstream);
  }
});

test("CDP proxy refuses paths outside the discovery and browser WebSocket APIs", async () => {
  const upstream = http.createServer((_req, res) => res.end("{}"));
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1",
    listenPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: upstreamAddress.port
  });
  try {
    const address = await proxy.listen();
    const response = await new Promise((resolve, reject) => {
      const request = http.get({ hostname: "127.0.0.1", port: address.port, path: "/etc/passwd" }, resolve);
      request.once("error", reject);
    });
    assert.equal(response.statusCode, 404);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "not found");
    const discoveryResponse = await new Promise((resolve, reject) => {
      const request = http.get({ hostname: "127.0.0.1", port: address.port, path: "/json/list" }, resolve);
      request.once("error", reject);
    });
    assert.equal(discoveryResponse.statusCode, 404);
    discoveryResponse.resume();
    const methodResponse = await new Promise((resolve, reject) => {
      const request = http.request({ hostname: "127.0.0.1", port: address.port, path: "/json/version", method: "POST" }, resolve);
      request.once("error", reject);
      request.end();
    });
    assert.equal(methodResponse.statusCode, 405);
    methodResponse.resume();
  } finally {
    await proxy.close();
    await close(upstream);
  }
});
