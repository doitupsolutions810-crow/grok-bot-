// Shared browser sidecar: persistent Chromium profile with a narrowly proxied CDP endpoint.
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright");
const { createCdpProxy } = require("./cdp-proxy.cjs");

const browserPort = Number(process.env.BROWSER_CDP_UPSTREAM_PORT || 9222);
const proxyPort = Number(process.env.BROWSER_CDP_PORT || 3000);
const readyUrl = `http://127.0.0.1:${proxyPort}/json/version`;

async function main() {
  for (const [name, value] of [["BROWSER_CDP_UPSTREAM_PORT", browserPort], ["BROWSER_CDP_PORT", proxyPort]]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${name} must be an integer between 1 and 65535`);
    }
  }
  if (browserPort === proxyPort) throw new Error("CDP upstream and proxy ports must differ");

  const proxy = createCdpProxy({ listenHost: "0.0.0.0", listenPort: proxyPort, upstreamPort: browserPort });
  await proxy.listen();
  console.log(`[browser] CDP proxy listening on 0.0.0.0:${proxyPort}; Chromium remains on 127.0.0.1:${browserPort}`);

  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--user-data-dir=/profile",
    `--remote-debugging-port=${browserPort}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    "about:blank"
  ];

  const child = spawn(chromium.executablePath(), args, { stdio: "inherit", env: process.env });
  let spawnError = null;
  let shuttingDown = false;
  child.once("error", error => { spawnError = error; });
  child.once("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(`[browser] Chromium exited unexpectedly (code=${code}, signal=${signal})`);
      process.exitCode = code && code !== 0 ? code : 1;
      proxy.close().catch(error => console.error("[browser] proxy shutdown:", error.message));
    }
  });

  const shutdown = signal => {
    shuttingDown = true;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    proxy.close().catch(error => console.error("[browser] proxy shutdown:", error.message));
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (spawnError) throw new Error(`Could not start Chromium: ${spawnError.message}`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Chromium exited before CDP became ready (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const response = await fetch(readyUrl, { signal: AbortSignal.timeout(4_000) });
      if (response.ok) {
        const payload = await response.json();
        if (typeof payload.webSocketDebuggerUrl === "string"
            && payload.webSocketDebuggerUrl.startsWith("ws")) {
          console.log(`[browser] CDP ready through proxy at 0.0.0.0:${proxyPort}; persistent profile at /profile`);
          return;
        }
      }
    } catch {}
    await delay(1_000);
  }

  shutdown("SIGTERM");
  throw new Error(`Chromium did not expose a valid CDP endpoint through ${readyUrl}`);
}

main().catch(error => {
  console.error("[browser] fatal:", error);
  process.exitCode = 1;
});
