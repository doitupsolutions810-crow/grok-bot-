import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tooPowerful } from '../../src/agents/research-env.js';
import { createSpec, validateNodeConfig } from '../../src/agents/nodes.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/agents.json', import.meta.url), 'utf8'));
const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
const envExample = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');

test('unattended research is shell-free unless the owner explicitly opts in', () => {
  const previous = process.env.RESEARCH_ALLOW_FULL_TOOLS;
  try {
    delete process.env.RESEARCH_ALLOW_FULL_TOOLS;
    for (const tool of ['terminal', 'node.exec', 'harness.propose', 'computer', '*']) {
      assert.equal(tooPowerful({ tools: [tool] }), true, tool + ' must be refused by default');
    }
    assert.equal(tooPowerful({ tools: ['web.search', 'web.fetch', 'web.scrape', 'github'] }), false);
    process.env.RESEARCH_ALLOW_FULL_TOOLS = 'false';
    assert.equal(tooPowerful({ tools: ['terminal'] }), true);
    process.env.RESEARCH_ALLOW_FULL_TOOLS = 'true';
    assert.equal(tooPowerful({ tools: ['terminal'] }), false, 'explicit owner opt-in remains available');
  } finally {
    if (previous === undefined) delete process.env.RESEARCH_ALLOW_FULL_TOOLS;
    else process.env.RESEARCH_ALLOW_FULL_TOOLS = previous;
  }
});

test('research and verifier agent nodes are isolated from container network and resource bounded', () => {
  for (const id of ['grok-researcher', 'grok-scout', 'grok-verifier']) {
    const agent = cfg.agents.find((item) => item.id === id);
    assert.ok(agent, 'missing research agent ' + id);
    assert.equal(agent.network, 'none');
    assert.deepEqual(agent.resources, { cpus: 1, memoryMb: 1536, pids: 256 });
    assert.deepEqual(validateNodeConfig(agent), []);
    assert.equal(tooPowerful(agent), false);
    const spec = createSpec('grok-node-' + id, agent);
    assert.equal(spec.HostConfig.NetworkMode, 'none');
    assert.equal(spec.HostConfig.NanoCpus, 1_000_000_000);
    assert.equal(spec.HostConfig.Memory, 1536 * 1024 * 1024);
    assert.equal(spec.HostConfig.PidsLimit, 256);
    assert.ok(spec.HostConfig.SecurityOpt.includes('no-new-privileges'));
  }
});

test('research agents use netguarded host tools rather than browser or arbitrary MCP network access', () => {
  for (const id of ['grok-researcher', 'grok-scout']) {
    const agent = cfg.agents.find((item) => item.id === id);
    assert.ok(agent.tools.includes('web.search'));
    assert.ok(agent.tools.includes('web.fetch'));
    assert.ok(agent.tools.includes('web.scrape'));
    assert.ok(agent.tools.includes('github'));
    assert.ok(!agent.tools.includes('browser'));
    assert.ok(!agent.tools.includes('mcp'));
  }
  const verifier = cfg.agents.find((item) => item.id === 'grok-verifier');
  assert.deepEqual(verifier.tools, ['web.search', 'web.fetch', 'web.scrape', 'github']);
});

test('default Researcher teammate is shell-free and network-isolated', () => {
  const researcher = cfg.bots.find((item) => item.id === 'researcher');
  assert.ok(researcher);
  assert.equal(researcher.network, 'none');
  assert.equal(tooPowerful(researcher), false);
  assert.ok(!researcher.tools.some((tool) => ['terminal', '*', 'computer'].includes(tool)));
});

test('AVRONE dispatch secret is explicitly injected and never has a committed default', () => {
  assert.match(compose, /AVRONE_I2_DISPATCH_TOKEN:\s+\$\{AVRONE_I2_DISPATCH_TOKEN:-\}/);
  assert.match(envExample, /^AVRONE_I2_DISPATCH_TOKEN=\s+# separate shared secret; matches LICP AVRONE_GROK_BOT_TOKEN/m);
  assert.match(compose, /AVRONE_I2_DISPATCH_MAX_OUTSTANDING:\s+\$\{AVRONE_I2_DISPATCH_MAX_OUTSTANDING:-100}/);
  assert.match(compose, /AVRONE_I2_EXECUTION_MODE:\s+\$\{AVRONE_I2_EXECUTION_MODE:-host-process-restricted}/);
  assert.match(envExample, /^AVRONE_I2_EXECUTION_MODE=host-process-restricted/m);
});

test('Firecracker deployment variables are unique and map to the exact host-preflight names', () => {
  const composeKeys = [...compose.matchAll(/^\s{6}(AVRONE_I2_[A-Z0-9_]+):/gm)].map(match => match[1]);
  const exampleKeys = [...envExample.matchAll(/^(AVRONE_I2_[A-Z0-9_]+)=/gm)].map(match => match[1]);
  assert.equal(new Set(composeKeys).size, composeKeys.length, 'Compose contains duplicate AVRONE_I2 environment keys');
  assert.equal(new Set(exampleKeys).size, exampleKeys.length, '.env.example contains duplicate AVRONE_I2 variables');
  assert.match(compose, /^\s{6}AVRONE_I2_JAILER_BIN:\s+\$\{AVRONE_I2_JAILER_BIN:-\}/m);
  assert.match(compose, /^\s{6}AVRONE_I2_JAILER_BIN_SHA256:\s+\$\{AVRONE_I2_JAILER_BIN_SHA256:-\}/m);
  assert.match(envExample, /^AVRONE_I2_FIRECRACKER_UID=100000$/m);
  assert.match(envExample, /^AVRONE_I2_FIRECRACKER_GID=100000$/m);
});
