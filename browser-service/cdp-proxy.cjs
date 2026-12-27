// Narrow reverse proxy for Chromium's loopback-only DevTools endpoint.
// The upstream is fixed to localhost; callers cannot select arbitrary hosts.
const http = require("node:http");
const net = require("node:net");

function createCdpProxy({
  listenHost = "0.0.0.0",
  listenPort = 3000,
  upstreamHost = "127.0.0.1",
  upstreamPort = 9222,
  advertisedHost = "browser:3000"
} = {}) {
  const allowedHttpPath = path => path === "/json/version" || path === "/json/version/";
  const allowedWsPath = path => path.startsWith("/devtools/browser/");

  const server = http.createServer((req, res) => {
    if (req.method !== "GET" || !allowedHttpPath(req.url || "")) {
      const status = req.method === "GET" ? 404 : 405;
      res.writeHead(status, { "content-type": "text/plain", "connection": "close", ...(status === 405 ? { allow: "GET" } : {}) });
      res.end(status === 405 ? "method not allowed" : "not found");
      return;
    }

    const upstream = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method: req.method,
      // Playwright requests /json/version/; Chromium exposes the canonical path without the slash.
      path: req.url === "/json/version/" ? "/json/version" : req.url,
      headers: { ...req.headers, host: `${upstreamHost}:${upstreamPort}`, connection: "close", "accept-encoding": "identity" }
    }, upstreamRes => {
      const chunks = [];
      upstreamRes.on("data", chunk => chunks.push(chunk));
      upstreamRes.on("end", () => {
        let body = Buffer.concat(chunks);
        const headers = { ...upstreamRes.headers };
        const contentType = String(headers["content-type"] || "");
        if (contentType.includes("application/json") && body.length) {
          try {
            const payload = JSON.parse(body.toString("utf8"));
            const advertised = payload.webSocketDebuggerUrl;
            if (typeof advertised === "string") {
              const upstreamUrl = new URL(advertised);
              const scheme = upstreamUrl.protocol === "wss:" ? "wss:" : "ws:";
              payload.webSocketDebuggerUrl = `${scheme}//${advertisedHost}${upstreamUrl.pathname}${upstreamUrl.search}`;
              body = Buffer.from(JSON.stringify(payload));
              headers["content-length"] = String(body.length);
            }
          } catch {
            // Preserve the upstream response if it is not the expected JSON shape.
          }
        }
        delete headers["transfer-encoding"];
        res.writeHead(upstreamRes.statusCode || 502, headers);
        res.end(body);
      });
    });

    upstream.on("error", error => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`CDP upstream unavailable: ${error.message}`);
    });
    req.pipe(upstream);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    if (!allowedWsPath(req.url || "")) {
      clientSocket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstreamSocket = net.connect(upstreamPort, upstreamHost, () => {
      const headers = { ...req.headers, host: `${upstreamHost}:${upstreamPort}` };
      const headerText = Object.entries(headers)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`)
        .join("\r\n");
      upstreamSocket.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headerText}\r\n\r\n`);
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    upstreamSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstreamSocket.destroy());
    clientSocket.on("close", () => upstreamSocket.destroy());
  });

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
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  };
}

module.exports = { createCdpProxy };
