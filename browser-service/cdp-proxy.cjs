// Narrow reverse proxy for Chromium's browser-level DevTools Protocol endpoint.
// The upstream is fixed to loopback; callers cannot select arbitrary hosts or paths.
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");

const MAX_VERSION_BYTES = 32 * 1024;
const BROWSER_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9_-]{1,128}$/;

function parseBrowserWsUrl(value, upstreamPort) {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("Chromium returned an invalid browser WebSocket URL");
  }
  let url;
  try { url = new URL(value); }
  catch { throw new Error("Chromium returned an invalid browser WebSocket URL"); }
  if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" ||
      Number(url.port) !== upstreamPort || url.username || url.password ||
      url.search || url.hash || !BROWSER_PATH_RE.test(url.pathname)) {
    throw new Error("Chromium browser WebSocket URL is outside the loopback browser endpoint");
  }
  return url.pathname;
}

function safeHeader(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength &&
    !/[\r\n\x00-\x1f\x7f]/.test(value);
}

function hasUpgradeToken(value) {
  return typeof value === "string" && value.split(",").some(part => part.trim().toLowerCase() === "upgrade");
}

function writeHttpError(socket, status, message) {
  if (socket.destroyed) return;
  const body = Buffer.from(message, "utf8");
  const headers = Buffer.from(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`,
    "utf8"
  );
  socket.end(Buffer.concat([headers, body]));
}

function createCdpProxy({
  listenHost = "0.0.0.0",
  listenPort = 3000,
  upstreamHost = "127.0.0.1",
  upstreamPort = 9222,
  browserWsPath,
  advertisedHost = "browser:3000"
} = {}) {
  if (upstreamHost !== "127.0.0.1") throw new Error("CDP upstream must be loopback");
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw new Error("invalid CDP upstream port");
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) throw new Error("invalid proxy listen port");
  if (typeof advertisedHost !== "string" || !/^[a-z0-9.-]+:[0-9]{1,5}$/i.test(advertisedHost)) throw new Error("invalid advertised browser authority");
  if (typeof browserWsPath !== "string" || !BROWSER_PATH_RE.test(browserWsPath)) throw new Error("invalid browser WebSocket path");

  const activeSockets = new Set();
  const server = http.createServer((request, response) => {
    let url;
    try { url = new URL(request.url || "", "http://cdp-proxy.invalid"); }
    catch { response.writeHead(400, { connection: "close" }); response.end("bad request"); return; }

    const allowedPath = url.pathname === "/json/version" || url.pathname === "/json/version/";
    if (!allowedPath || url.search || url.hash) {
      response.writeHead(404, { "content-type": "text/plain", connection: "close" });
      response.end("not found");
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405, { "content-type": "text/plain", allow: "GET", connection: "close" });
      response.end("method not allowed");
      return;
    }

    const upstream = http.request({
      hostname: "127.0.0.1",
      port: upstreamPort,
      method: "GET",
      path: "/json/version",
      headers: {
        host: `127.0.0.1:${upstreamPort}`,
        accept: "application/json",
        "accept-encoding": "identity",
        connection: "close"
      },
      agent: false
    }, upstreamResponse => {
      const chunks = [];
      let bytes = 0;
      upstreamResponse.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > MAX_VERSION_BYTES) {
          upstream.destroy(new Error("CDP discovery response too large"));
          return;
        }
        chunks.push(chunk);
      });
      upstreamResponse.on("end", () => {
        if (upstreamResponse.statusCode !== 200) {
          response.writeHead(502, { "content-type": "text/plain", connection: "close" });
          response.end("CDP upstream discovery failed");
          return;
        }
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const path = parseBrowserWsUrl(payload.webSocketDebuggerUrl, upstreamPort);
          if (path !== browserWsPath) throw new Error("Chromium browser endpoint changed");
          payload.webSocketDebuggerUrl = `ws://${advertisedHost}${browserWsPath}`;
          const body = Buffer.from(JSON.stringify(payload));
          response.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(body.length),
            "cache-control": "no-store",
            connection: "close"
          });
          response.end(body);
        } catch {
          response.writeHead(502, { "content-type": "text/plain", connection: "close" });
          response.end("invalid CDP discovery response");
        }
      });
    });
    upstream.setTimeout(3000, () => upstream.destroy(new Error("CDP discovery timed out")));
    upstream.once("error", () => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain", connection: "close" });
      response.end("CDP upstream unavailable");
    });
    request.resume();
    upstream.end();
  });

  server.on("connection", socket => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  });

  server.on("upgrade", (request, clientSocket, head) => {
    let url;
    try { url = new URL(request.url || "", "http://cdp-proxy.invalid"); }
    catch {
      writeHttpError(clientSocket, "400 Bad Request", "bad request");
      return;
    }
    // BROWSER_WS remains compatible with ws://browser:3000; that root route is
    // pinned to the one browser UUID discovered by the sidecar at startup.
    const requestedPath = url.pathname === "/" ? browserWsPath : url.pathname;
    const pathAllowed = requestedPath === browserWsPath && !url.search && !url.hash;
    const key = request.headers["sec-websocket-key"];
    let decodedKey = Buffer.alloc(0);
    try { decodedKey = Buffer.from(typeof key === "string" ? key : "", "base64"); } catch {}
    const handshakeValid =
      request.method === "GET" &&
      pathAllowed &&
      request.headers.upgrade?.toLowerCase() === "websocket" &&
      hasUpgradeToken(request.headers.connection) &&
      request.headers["sec-websocket-version"] === "13" &&
      decodedKey.length === 16 &&
      safeHeader(key, 64);
    if (!handshakeValid) {
      writeHttpError(clientSocket, pathAllowed ? "400 Bad Request" : "404 Not Found",
        pathAllowed ? "invalid WebSocket handshake" : "not found");
      return;
    }

    const upstream = net.createConnection({ host: "127.0.0.1", port: upstreamPort });
    activeSockets.add(upstream);
    upstream.once("close", () => activeSockets.delete(upstream));
    upstream.setTimeout(5000);
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      const headers = [
        `GET ${browserWsPath} HTTP/1.1`,
        `Host: 127.0.0.1:${upstreamPort}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13"
      ];
      const origin = request.headers.origin;
      if (safeHeader(origin, 2048)) headers.push(`Origin: ${origin}`);
      const protocols = request.headers["sec-websocket-protocol"];
      if (safeHeader(protocols, 512)) headers.push(`Sec-WebSocket-Protocol: ${protocols}`);
      upstream.write(headers.join("\r\n") + "\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const fail = () => {
      if (!clientSocket.destroyed && !upstream.destroyed) writeHttpError(clientSocket, "502 Bad Gateway", "CDP WebSocket unavailable");
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.once("error", fail);
    upstream.once("timeout", fail);
    clientSocket.once("error", () => upstream.destroy());
    clientSocket.once("close", () => upstream.destroy());
  });

  let closePromise = null;
  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = error => { server.off("listening", onListening); reject(error); };
        const onListening = () => { server.off("error", onError); resolve(server.address()); };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(listenPort, listenHost);
      });
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = new Promise(resolve => {
        for (const socket of activeSockets) socket.destroy();
        if (!server.listening) { resolve(); return; }
        server.close(() => resolve());
      });
      return closePromise;
    }
  };
}

module.exports = { createCdpProxy, parseBrowserWsUrl };
