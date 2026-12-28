async function main() {
  for (const [name, value] of [["PORT", PORT], ["CDP_PORT", CDP_PORT]]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${name} must be an integer between 1 and 65535`);
    }
  }
  if (PORT === CDP_PORT) throw new Error("PORT and CDP_PORT must differ");
  if (!/^[a-z0-9.-]+:[0-9]{1,5}$/i.test(ADVERTISED_HOST)) {
    throw new Error("BROWSER_CDP_ADVERTISED_HOST must be a fixed host:port authority");
  }

  const context = await chromium.launchPersistentContext(PROFILE, {
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: [
      `--remote-debugging-port=${CDP_PORT}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check"
    ]
  });
  if (!context.pages().length) await context.newPage();

  let browserWsPath = null;
  for (let attempt = 0; attempt < 50 && !browserWsPath; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(2500)
      });
      if (!response.ok) throw new Error(`CDP discovery returned HTTP ${response.status}`);
      const version = await response.json();
      browserWsPath = parseBrowserWsUrl(version.webSocketDebuggerUrl, CDP_PORT);
    } catch (error) {
      if (attempt === 49) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  if (!browserWsPath) throw new Error("Chromium did not expose a valid browser CDP WebSocket endpoint");

  const proxy = createCdpProxy({
    listenHost: "0.0.0.0",
    listenPort: PORT,
    upstreamHost: "127.0.0.1",
    upstreamPort: CDP_PORT,
    browserWsPath,
    advertisedHost: ADVERTISED_HOST
  });
  await proxy.listen();
  console.log(`[browser] restricted CDP proxy listening on ${ADVERTISED_HOST}; Chromium remains on 127.0.0.1:${CDP_PORT}`);

  let shuttingDown = false;
  const shutdown = async signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[browser] received ${signal}; shutting down CDP proxy and Chromium`);
    await proxy.close().catch(error => console.error("[browser] proxy shutdown:", error.message));
    await context.close().catch(() => {});
    process.exit(0);
  };
  context.on("close", () => {
    if (!shuttingDown) {
      console.error("[browser] browser context closed unexpectedly");
      proxy.close().catch(() => {});
      process.exitCode = 1;
    }
  });
  process.once("SIGINT", () => { void shutdown("SIGINT"); });
  process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
}

main().catch(error => {
  console.error("[browser] service failed:", error);
  process.exit(1);
});
