import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Construct the retired token without embedding it in this guard itself.
const forbidden = String.fromCharCode(103, 114, 111, 107);
const skipped = new Set([".git", "node_modules", "data", "models", "voices", "dist", "build", "coverage"]);
const textNames = new Set(["Dockerfile", "Makefile", ".gitignore", ".dockerignore"]);
const textExtensions = new Set([".py", ".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".sh", ".ps1", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".html", ".css", ".env", ".example", ".conf", ".ini", ".xml", ".sql", ".properties"]);
const hits = [];
function scan(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory() && skipped.has(item.name)) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) { scan(full); continue; }
    if (!item.isFile() || (!textNames.has(item.name) && !textExtensions.has(path.extname(item.name).toLowerCase()))) continue;
    let content;
    try { content = readFileSync(full, "utf8"); } catch { continue; }
    if (content.includes("\uFFFD")) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(forbidden)) hits.push({ file: full, line: i + 1 });
    }
  }
}
scan(process.cwd());
if (hits.length) {
  for (const hit of hits) console.error(`Retired brand reference: ${path.relative(process.cwd(), hit.file)}:${hit.line}`);
  process.exitCode = 1;
} else {
  console.log("Branding audit passed: no retired product-brand references found.");
}
