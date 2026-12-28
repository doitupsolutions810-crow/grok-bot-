"use strict";

const { chromium } = require("playwright");
const { createCdpProxy, parseBrowserWsUrl } = require("./cdp-proxy.cjs");
const { loadConfig } = require("./config.cjs");

const config = loadConfig();

async function discoverBrowserWsPath() {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${config.cdpPort}/json/version`,
        { signal: AbortSignal.timeout(2500) }
      );
      if (!response.ok) {
        throw new Error(`CDP discovery returned HTTP ${response.status}`);
      }
      const version = await response.json();
      return parseBrowserWsUrl(version.webSocketDebuggerUrl, config.cdpPort);
    } catch (error) {
      if (attempt === 49) {
        throw new Error("Chromium did not expose a valid browser CDP WebSocket endpoint", {
          cause: error
        });
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  throw new Error("Chromium browser CDP endpoint did not become ready");
}

async function main() {
  const context = await chromium.launchPersistentContext(config.profile, {
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: [
      `--remote-debugging-port=${config.cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check"
    ]
  });

  let proxy = null;
  let shuttingDown = false;
  try {
    const browserWsPath = await discoverBrowserWsPath();
    proxy = createCdpProxy({
      listenHost: "0.0.0.0",
      listenPort: config.port,
      upstreamHost: "127.0.0.1",
      upstreamPort: config.cdpPort,
      browserWsPath,
      advertisedHost: config.advertisedHost
    });
    await proxy.listen();
    console.log(
      `[browser] restricted CDP proxy listening on ${config.advertisedHost}; ` +
      `Chromium remains on 127.0.0.1:${config.cdpPort}`
    );
  } catch (error) {
    await proxy?.close().catch(() => {});
    await context.close().catch(() => {});
    throw error;
  }

  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[browser] received ${signal}; shutting down CDP proxy and Chromium`);
    await proxy.close().catch(error =>
      console.error("[browser] proxy shutdown:", error.message)
    );
    await context.close().catch(() => {});
    process.exitCode = 0;
  };

  context.on("close", () => {
    if (shuttingDown) return;
    console.error("[browser] browser context closed unexpectedly");
    void proxy.close().finally(() => { process.exitCode = 1; });
  });

  process.once("SIGINT", () => { void shutdown("SIGINT"); });
  process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
}

main().catch(error => {
  console.error("[browser] service failed:", error);
  process.exit(1);
});
