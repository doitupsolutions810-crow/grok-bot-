import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("public product surfaces use the independent AVRONE Agent Network identity", async () => {
  const [readme, html, pkg, launcher, benchmark] = await Promise.all([
    read("../../README.md"),
    read("../../public/index.html"),
    read("../../package.json"),
    read("../../launch.sh"),
    read("../../tools/model_bench.py")
  ]);
  assert.match(readme, /^# AVRONE Agent Network$/m);
  assert.match(html, /<title>AVRONE Agent Network<\/title>/);
  assert.match(html, /<h1>AVRONE Agent Network<\/h1>/);
  assert.equal(JSON.parse(pkg).name, "avrone-agent-network");
  assert.doesNotMatch(readme, /Grok Bot|Grok Heavy/);
  assert.doesNotMatch(html, /Grok Bot|Grok Heavy/);
  assert.doesNotMatch(launcher, /Grok Bot|GROK BOT LIVE|Grok Heavy/);
  assert.doesNotMatch(benchmark, /Grok Bot|Grok Heavy/);
});

test("branding migration retains explicit compatibility identifiers", async () => {
  const [readme, compose, agents, env, html] = await Promise.all([
    read("../../README.md"),
    read("../../docker-compose.yml"),
    read("../../config/agents.json"),
    read("../../.env.example"),
    read("../../public/index.html")
  ]);
  assert.match(readme, /existing Docker Compose service.*grok-bot/);
  assert.match(compose, /^  grok-bot:/m);
  assert.match(agents, /"id": "grok-main"/);
  assert.match(env, /^GROK_SQUAD_N=/m);
  assert.match(html, /localStorage\.getItem\("grokbot\.apiToken"\)/);
  assert.match(html, /localStorage\.setItem\("avroneAgentNetwork\.apiToken"/);
});
