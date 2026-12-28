import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createCdpProxy, parseBrowserWsUrl } = require("../../browser-service/cdp-proxy.cjs");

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
  return new Promise(resolve => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

function request(port, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method }, resolve);
    req.once("error", reject);
    req.end();
  });
}

test("CDP proxy exposes only version discovery and rewrites the fixed browser WebSocket URL", async () => {
  const browserPath = "/devtools/browser/test-browser-123";
  const upstream = http.createServer((req, res) => {
    assert.equal(req.url, "/json/version");
    assert.equal(req.headers.host, `127.0.0.1:${upstream.address().port}`);
    const body = JSON.stringify({
      Browser: "HeadlessChrome/test",
      webSocketDebuggerUrl: `ws://127.0.0.1:${upstream.address().port}${browserPath}`
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1", listenPort: 0,
    upstreamPort: upstreamAddress.port, browserWsPath: browserPath
  });
  try {
    const address = await proxy.listen();
    const response = await request(address.port, "/json/version/");
    assert.equal(response.statusCode, 200);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(payload.webSocketDebuggerUrl, `ws://browser:3000${browserPath}`);
    assert.equal(payload.Browser, "HeadlessChrome/test");
  } finally {
    await proxy.close();
    await close(upstream);
  }
});

test("CDP proxy rejects list, arbitrary HTTP paths, query strings and non-GET methods", async () => {
  const upstream = http.createServer((_req, res) => res.end("{}"));
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1", listenPort: 0,
    upstreamPort: upstreamAddress.port, browserWsPath: "/devtools/browser/test-id"
  });
  try {
    const address = await proxy.listen();
    for (const path of ["/json/list", "/json/version?url=http://example.com", "/"]) {
      const response = await request(address.port, path);
      assert.equal(response.statusCode, 404, path);
      response.resume();
    }
    const post = await request(address.port, "/json/version", "POST");
    assert.equal(post.statusCode, 405);
    post.resume();
  } finally {
    await proxy.close();
    await close(upstream);
  }
});

test("browser WebSocket is pinned to the discovered browser path and fixed loopback upstream", async () => {
  const browserPath = "/devtools/browser/test-browser-456";
  let observed = null;
  const upstream = http.createServer();
  upstream.on("upgrade", (req, socket) => {
    observed = { url: req.url, host: req.headers.host, key: req.headers["sec-websocket-key"] };
    const accept = require("node:crypto").createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.end([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "", ""
    ].join("\r\n"));
  });
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1", listenPort: 0,
    upstreamPort: upstreamAddress.port, browserWsPath: browserPath
  });
  let client;
  try {
    const address = await proxy.listen();
    client = net.connect(address.port, "127.0.0.1");
    const response = await new Promise((resolve, reject) => {
      let text = "";
      client.once("error", reject);
      client.on("data", chunk => {
        text += chunk.toString("utf8");
        if (text.includes("\r\n\r\n")) resolve(text);
      });
      client.once("connect", () => client.write([
        "GET / HTTP/1.1",
        "Host: browser:3000",
        "Connection: keep-alive, Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "", ""
      ].join("\r\n")));
    });
    assert.match(response, /^HTTP\/1\.1 101/);
    assert.deepEqual(observed, {
      url: browserPath,
      host: `127.0.0.1:${upstreamAddress.port}`,
      key: "dGhlIHNhbXBsZSBub25jZQ=="
    });
  } finally {
    client?.destroy();
    await proxy.close();
    await close(upstream);
  }
});

test("Chromium endpoint URL validation accepts only local browser DevTools endpoints", () => {
  assert.equal(parseBrowserWsUrl("ws://127.0.0.1:9222/devtools/browser/abc-123", 9222),
    "/devtools/browser/abc-123");
  for (const value of [
    "ws://example.com:9222/devtools/browser/abc",
    "ws://127.0.0.1:9223/devtools/browser/abc",
    "ws://127.0.0.1:9222/devtools/page/abc",
    "ws://127.0.0.1:9222/devtools/browser/abc?x=1",
    "wss://127.0.0.1:9222/devtools/browser/abc"
  ]) assert.throws(() => parseBrowserWsUrl(value, 9222));
});


test("CDP proxy refuses WebSocket paths other than the current browser endpoint", async () => {
  let upstreamUpgrade = false;
  const upstream = http.createServer();
  upstream.on("upgrade", (_request, socket) => {
    upstreamUpgrade = true;
    socket.destroy();
  });
  const upstreamAddress = await listen(upstream);
  const proxy = createCdpProxy({
    listenHost: "127.0.0.1", listenPort: 0,
    upstreamPort: upstreamAddress.port, browserWsPath: "/devtools/browser/allowed-id"
  });
  let client;
  try {
    const address = await proxy.listen();
    client = net.connect(address.port, "127.0.0.1");
    const response = await new Promise((resolve, reject) => {
      let text = "";
      client.once("error", reject);
      client.on("data", chunk => {
        text += chunk.toString("utf8");
        if (text.includes("\\r\\n\\r\\n")) resolve(text);
      });
      client.once("connect", () => client.write([
        "GET /devtools/page/not-allowed HTTP/1.1",
        "Host: browser:3000",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "", ""
      ].join("\\r\\n")));
    });
    assert.match(response, /^HTTP\\/1\\.1 404/);
    assert.equal(upstreamUpgrade, false);
  } finally {
    client?.destroy();
    await proxy.close();
    await close(upstream);
  }
});
