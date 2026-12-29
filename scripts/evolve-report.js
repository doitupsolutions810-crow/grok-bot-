import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const DEFAULT_LIMITS = Object.freeze({
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxFiles: 5000,
  maxDirectories: 2000,
  maxEntries: 20000,
  maxDepth: 32,
  maxEvents: 100000,
  maxUniqueKinds: 256,
  maxUniqueTools: 256,
});

function boundedPositiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, fallback) : fallback;
}

function incrementBounded(bucket, keys, key, limit) {
  if (!keys.has(key)) {
    if (keys.size >= limit) return false;
    keys.add(key);
  }
  bucket[key] = (bucket[key] || 0) + 1;
  return true;
}

/**
 * Read one log only after checking it is a regular, non-symlink file.
 * O_NOFOLLOW closes the lstat/open race on supported platforms; inode
 * comparison provides an additional guard where O_NOFOLLOW is absent.
 */
function readLogFile(path, expectedStat, limitBytes) {
  let fd;
  try {
    const noFollow = constants.O_NOFOLLOW || 0;
    const nonBlock = constants.O_NONBLOCK || 0;
    fd = openSync(path, constants.O_RDONLY | noFollow | nonBlock);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expectedStat.dev || opened.ino !== expectedStat.ino) {
      return { ok: false, reason: "not-regular-or-changed" };
    }
    if (opened.size > limitBytes) return { ok: false, reason: "file-limit" };

    // Read at most limitBytes + 1 so concurrent growth cannot bypass the cap.
    const buffer = Buffer.alloc(Math.min(limitBytes + 1, DEFAULT_LIMITS.maxFileBytes + 1));
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total > limitBytes) return { ok: false, reason: "file-limit" };
    return { ok: true, content: buffer.subarray(0, total).toString("utf8"), bytes: total };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export function scanRuns(dataDir, options = {}) {
  const limits = {
    maxFileBytes: boundedPositiveInteger(options.maxFileBytes, DEFAULT_LIMITS.maxFileBytes),
    maxTotalBytes: boundedPositiveInteger(options.maxTotalBytes, DEFAULT_LIMITS.maxTotalBytes),
    maxFiles: boundedPositiveInteger(options.maxFiles, DEFAULT_LIMITS.maxFiles),
    maxDirectories: boundedPositiveInteger(options.maxDirectories, DEFAULT_LIMITS.maxDirectories),
    maxEntries: boundedPositiveInteger(options.maxEntries, DEFAULT_LIMITS.maxEntries),
    maxDepth: boundedPositiveInteger(options.maxDepth, DEFAULT_LIMITS.maxDepth),
    maxEvents: boundedPositiveInteger(options.maxEvents, DEFAULT_LIMITS.maxEvents),
    maxUniqueKinds: boundedPositiveInteger(options.maxUniqueKinds, DEFAULT_LIMITS.maxUniqueKinds),
    maxUniqueTools: boundedPositiveInteger(options.maxUniqueTools, DEFAULT_LIMITS.maxUniqueTools),
  };
  const stats = {
    files: 0,
    events: 0,
    byKind: Object.create(null),
    toolCalls: Object.create(null),
    errors: 0,
    bytesRead: 0,
    skippedFiles: 0,
    skippedDirectories: 0,
    corruptLines: 0,
    truncated: false,
  };

  let root;
  try {
    root = realpathSync(dataDir);
    if (!lstatSync(root).isDirectory()) return stats;
  } catch {
    return stats;
  }

  const stack = [{ dir: root, depth: 0 }];
  const kindKeys = new Set();
  const toolKeys = new Set();
  let directories = 0;
  let entriesSeen = 0;
  let eventLimitReached = false;
  while (stack.length && !eventLimitReached) {
    if (directories >= limits.maxDirectories || entriesSeen >= limits.maxEntries) {
      stats.truncated = true;
      break;
    }
    const current = stack.pop();
    directories++;
    let directory;
    try {
      directory = opendirSync(current.dir);
    } catch {
      stats.skippedDirectories++;
      continue;
    }

    try {
      // Stream directory entries instead of readdirSync(), which materializes
      // an arbitrarily large directory before maxEntries can take effect.
      while (true) {
        if (eventLimitReached) break;
        const entry = directory.readSync();
        if (entry === null) break;
        entriesSeen++;
        if (entriesSeen > limits.maxEntries) {
          stats.truncated = true;
          break;
        }
        const path = join(current.dir, entry.name);
        let itemStat;
        try {
          itemStat = lstatSync(path);
        } catch {
          stats.skippedFiles++;
          continue;
        }

        // Never descend through or read a symlink, even when it points back
        // into DATA_DIR. The entry is inspected with lstat before it is used.
        if (itemStat.isSymbolicLink()) {
          stats.skippedFiles++;
          continue;
        }
        if (itemStat.isDirectory()) {
          if (current.depth >= limits.maxDepth) {
            stats.skippedDirectories++;
            stats.truncated = true;
          } else {
            stack.push({ dir: path, depth: current.depth + 1 });
          }
          continue;
        }
        if (!itemStat.isFile() || !entry.name.endsWith(".jsonl")) continue;

        if (stats.files >= limits.maxFiles) {
          stats.truncated = true;
          break;
        }
        stats.files++;
        const remaining = limits.maxTotalBytes - stats.bytesRead;
        const fileLimit = Math.min(limits.maxFileBytes, remaining);
        if (fileLimit <= 0 || itemStat.size > fileLimit) {
          stats.skippedFiles++;
          stats.truncated = true;
          continue;
        }

        const read = readLogFile(path, itemStat, fileLimit);
        if (!read.ok) {
          stats.skippedFiles++;
          if (read.reason === "file-limit") stats.truncated = true;
          continue;
        }
        stats.bytesRead += read.bytes;

        for (const line of read.content.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (stats.events >= limits.maxEvents) {
            stats.truncated = true;
            eventLimitReached = true;
            break;
          }
          let event;
          try {
            event = JSON.parse(trimmed);
          } catch {
            stats.corruptLines++;
            continue;
          }
          if (!event || typeof event !== "object" || Array.isArray(event)) {
            stats.corruptLines++;
            continue;
          }
          stats.events++;
          const rawKind = event.kind ?? event.type;
          const kind = typeof rawKind === "string" && rawKind.trim()
            ? rawKind.trim().slice(0, 128)
            : "event";
          if (!incrementBounded(stats.byKind, kindKeys, kind, limits.maxUniqueKinds)) {
            stats.truncated = true;
          }

          const rawTool = event.tool ?? event.name;
          const tool = typeof rawTool === "string" && rawTool.trim()
            ? rawTool.trim().slice(0, 160)
            : "";
          if (kind.toLowerCase().includes("tool") && tool
              && !incrementBounded(stats.toolCalls, toolKeys, tool, limits.maxUniqueTools)) {
            stats.truncated = true;
          }
          if (kind.toLowerCase().includes("error") || Boolean(event.error)) stats.errors++;
        }
      }
    } finally {
      try { directory.closeSync(); } catch { /* already closed */ }
    }
  }
  return stats;
}

export function listSkills(skillsDir) {
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const entry of entries) {
    const path = join(skillsDir, entry.name);
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory() || (st.isFile() && entry.name.endsWith(".md"))) names.push(entry.name);
    } catch {
      // A disappearing or unreadable skill entry is omitted from this snapshot.
    }
  }
  return names.sort((a, b) => a.localeCompare(b));
}

const top = (object, count) =>
  Object.entries(object).sort((a, b) => b[1] - a[1]).slice(0, count);

function inlineCode(value) {
  const text = String(value)
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 240);
  const runs = text.match(/`+/g) || [];
  const fence = "`".repeat(Math.max(1, ...runs.map(run => run.length + 1)));
  const padding = /^[` ]|[` ]$/.test(text) ? " " : "";
  return fence + padding + text + padding + fence;
}

export function renderReport(stats, skills, generatedAt = new Date().toISOString()) {
  const toolLines = top(stats.toolCalls, 8);
  const proposals = [];
  if (stats.errors > 0) {
    proposals.push(`- ${stats.errors} error event(s) recorded — replay the failing flows and fix the top erroring tool first.`);
  }
  for (const [tool, count] of top(stats.toolCalls, 3)) {
    proposals.push(`- \`${inlineCode(tool)}\` is the most-used tool (${count} calls) — consider a replayable skill for its common flow.`);
  }
  if (!skills.length) {
    proposals.push("- No skills recorded yet — record one browser workflow so teammates can replay it.");
  }
  proposals.push("- Re-run the model bench (tools/model_bench.py) after any model or stack change; review measured results before changing routing.");

  return [
    "# EVOLVE — the agents' evolution report",
    "",
    `Generated ${generatedAt} from ${stats.files} run log(s), ${stats.events} event(s).`,
    `Scan: ${stats.bytesRead} byte(s) read; ${stats.skippedFiles} file(s) skipped; ${stats.corruptLines} corrupt line(s); bounded scan: ${stats.truncated ? "truncated" : "complete"}.`,
    "",
    "## Usage",
    "",
    ...top(stats.byKind, 12).map(([kind, count]) => `- ${inlineCode(kind)}: ${count}`),
    "",
    "## Top tools",
    "",
    ...(toolLines.length ? toolLines.map(([tool, count]) => `- \`${inlineCode(tool)}\`: ${count}`) : ["- (no tool calls recorded yet)"]),
    "",
    "## Skills",
    "",
    ...(skills.length ? skills.map(skill => `- ${inlineCode(skill)}`) : ["- none yet"]),
    "",
    "## Proposed next evolutions",
    "",
    ...proposals,
    "",
  ].join("\n");
}

export function writeReport(dataDir, markdown) {
  mkdirSync(dataDir, { recursive: true });
  const root = realpathSync(dataDir);
  const target = join(root, "EVOLVE.md");
  const temp = join(root, `.EVOLVE.md.${randomUUID()}.tmp`);
  let fd;
  try {
    // Exclusive creation prevents collisions. renameSync replaces a pre-existing
    // symlink itself rather than following its target.
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, markdown, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    return target;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { if (existsSync(temp)) unlinkSync(temp); } catch { /* cleanup is best effort */ }
    throw error;
  }
}

export function generateEvolutionReport(dataDir, skillsDir, options = {}) {
  const stats = scanRuns(dataDir, options);
  const skills = listSkills(skillsDir);
  const markdown = renderReport(stats, skills, options.generatedAt || new Date().toISOString());
  const output = writeReport(dataDir, markdown);
  return { stats, skills, markdown, output };
}
