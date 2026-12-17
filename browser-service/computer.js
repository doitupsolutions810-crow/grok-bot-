// Shared persistent Chromium service. Exposes the DevTools Protocol consumed
// by src/tools/browser.js and the /json/version readiness probe in preinstall.
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");

const executable = chromium.executablePath();
const args = [
  "--headless=new",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--remote-debugging-address=0.0.0.0",
  "--remote-debugging-port=3000",
  "--user-data-dir=/profile",
  "about:blank"
];

const child = spawn(executable, args, { stdio: "inherit" });
let stopping = false;

function stop(signal) {
  if (stopping) return;
  stopping = true;
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
child.on("error", error => {
  console.error("[browser] Chromium failed to start:", error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) {
    console.error("[browser] Chromium exited on signal", signal);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
