// Manual mutation testing (no deps). Usage: node scripts/mutate-agents.mjs [max] [seed]
// Flips one operator/limit at a time in agents-crud.js and registry.js, runs agent tests,
// restores the source after every mutant (never leaves mutated code behind).
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const FILES = ['src/middleware/agents-crud.js', 'src/agents/registry.js'];
const TESTS = ['tests/unit/agents-edge.test.mjs'];
const SWAPS = [[/ === /, ' !== '], [/ !== /, ' === '], [/ >= /, ' > '], [/ <= /, ' < '], [/ > /, ' >= '], [/ < /, ' <= '], [/ && /, ' || '], [/ \|\| /, ' && '], [/\btrue\b/, 'false'], [/\bfalse\b/, 'true']];
const max = Number(process.argv[2] || 60); let s = Number(process.argv[3] || 1);
const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const sites = [];
for (const f of FILES) {
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((l, i) => { if (/^\s*(\/\/|\*)/.test(l)) return; SWAPS.forEach(([re, to], k) => { if (re.test(l)) sites.push({ f, i, k }); }); });
  // numeric limits
  lines.forEach((l, i) => { if (/\b\d{2,}\b/.test(l) && !/^\s*\/\//.test(l)) sites.push({ f, i, k: 'num' }); });
}
for (let i = sites.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [sites[i], sites[j]] = [sites[j], sites[i]]; }
const survivors = []; let killed = 0, tried = 0;
for (const st of sites.slice(0, max)) {
  const orig = fs.readFileSync(st.f, 'utf8'); const lines = orig.split('\n'); const before = lines[st.i];
  let after = st.k === 'num' ? before.replace(/\b(\d{2,})\b/, (m) => String(Number(m) + 1)) : before.replace(SWAPS[st.k][0], SWAPS[st.k][1]);
  if (after === before) continue; lines[st.i] = after; tried++;
  try {
    fs.writeFileSync(st.f, lines.join('\n'));
    const r = spawnSync('node', ['--test', ...TESTS], { encoding: 'utf8', timeout: 120000 });
    if (r.status === 0) survivors.push(`${st.f}:${st.i + 1}  ${before.trim()}  =>  ${after.trim()}`); else killed++;
  } finally { fs.writeFileSync(st.f, orig); }
}
console.log(`mutants tried ${tried}, killed ${killed}, survived ${survivors.length}`);
survivors.forEach((x) => console.log('SURVIVED ' + x));
