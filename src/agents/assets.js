/** Content-addressed metadata references for generated multimodal assets.
 *
 * Binary bytes stay in the configured output volume. Metadata is stored separately
 * under DATA_DIR/assets, and public references expose only a protected API URI.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "../paths.js";

const MIME = new Map([
  [".png", { mime: "image/png", kind: "image" }],
  [".jpg", { mime: "image/jpeg", kind: "image" }],
  [".jpeg", { mime: "image/jpeg", kind: "image" }],
  [".webp", { mime: "image/webp", kind: "image" }],
  [".gif", { mime: "image/gif", kind: "image" }],
  [".wav", { mime: "audio/wav", kind: "audio" }],
  [".mp3", { mime: "audio/mpeg", kind: "audio" }],
  [".ogg", { mime: "audio/ogg", kind: "audio" }],
  [".flac", { mime: "audio/flac", kind: "audio" }],
  [".m4a", { mime: "audio/mp4", kind: "audio" }],
  [".mp4", { mime: "video/mp4", kind: "video" }],
  [".mov", { mime: "video/quicktime", kind: "video" }],
  [".webm", { mime: "video/webm", kind: "video" }],
  [".mkv", { mime: "video/x-matroska", kind: "video" }],
]);
const SENSITIVITY = new Set(["public", "internal", "private", "restricted"]);
const SECRET_KEY = /(password|secret|token|credential|api[_-]?key|private[_-]?key)/i;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

function maxAssetBytes() {
  const value = Number(process.env.ASSET_MAX_BYTES || DEFAULT_MAX_BYTES);
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, DEFAULT_MAX_BYTES)
    : DEFAULT_MAX_BYTES;
}

function validUuid(value) {
  if (typeof value !== "string") return false;
  try { return crypto.randomUUID && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
  catch { return false; }
}

function safeProvenance(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 32)
    throw new Error("asset provenance must be an object with at most 32 fields");
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!key || key.length > 64 || SECRET_KEY.test(key))
      throw new Error("asset provenance contains an invalid or secret-like field name");
    if (item !== null && !["string", "number", "boolean"].includes(typeof item))
      throw new Error(`asset provenance.${key} must be a scalar`);
    if (typeof item === "number" && !Number.isFinite(item))
      throw new Error(`asset provenance.${key} must be finite`);
    out[key] = item;
  }
  return out;
}

function hasMediaSignatureBytes(bytes, mime) {
  if (!Buffer.isBuffer(bytes)) return false;
  if (mime === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/gif") return bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"));
  if (mime === "image/webp") return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  if (mime === "audio/wav") return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WAVE";
  if (mime === "audio/mpeg") return bytes.length >= 3 &&
    (bytes.subarray(0, 3).toString("ascii") === "ID3" ||
     (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
  if (mime === "audio/ogg") return bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "OggS";
  if (mime === "audio/flac") return bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "fLaC";
  if (mime === "audio/mp4" || mime === "video/mp4" || mime === "video/quicktime")
    return bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp";
  if (mime === "video/webm" || mime === "video/x-matroska")
    return bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  return false;
}

function hasMediaSignature(file, mime) {
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(16);
    const count = fs.readSync(fd, header, 0, header.length, 0);
    return hasMediaSignatureBytes(header.subarray(0, count), mime);
  } finally { fs.closeSync(fd); }
}

function locateMedia({ filename, subfolder = "", assetRoot, allowedKinds }) {
  if (typeof filename !== "string" || !filename || filename.length > 255 ||
      filename === "." || filename === ".." || /[\\/\0]/.test(filename))
    throw new Error("asset filename must be a plain file name");
  if (typeof subfolder !== "string" || subfolder.length > 512 || subfolder.includes("\\") || subfolder.includes("\0"))
    throw new Error("asset subfolder is invalid");
  const folders = subfolder ? subfolder.split("/") : [];
  if (folders.some(part => !part || part === "." || part === ".." || part.length > 128))
    throw new Error("asset subfolder contains an unsafe path component");
  const media = MIME.get(path.extname(filename).toLowerCase());
  if (!media) throw new Error("unsupported media type");
  if (allowedKinds && !allowedKinds.includes(media.kind))
    throw new Error(`asset must be of type ${allowedKinds.join(" or ")}`);
  const root = fs.realpathSync(assetRoot || process.env.OUTPUT_DIR || "/output");
  const target = path.resolve(root, ...folders, filename);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith(".." + path.sep) || rel === ".." || path.isAbsolute(rel))
    throw new Error("asset path escapes the configured output directory");
  let cursor = root;
  for (const part of folders) {
    cursor = path.join(cursor, part);
    const st = fs.lstatSync(cursor);
    if (st.isSymbolicLink() || !st.isDirectory())
      throw new Error("asset subfolder must contain only real directories");
  }
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)
    throw new Error("asset must be a regular single-link file");
  if (st.size < 1 || st.size > maxAssetBytes())
    throw new Error(`asset size must be between 1 and ${maxAssetBytes()} bytes`);
  if (!hasMediaSignature(target, media.mime))
    throw new Error("asset bytes do not match the declared media type");
  return { root, target, size: st.size, mime: media.mime, kind: media.kind,
    dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function registryRoot(registryDir) {
  const dir = registryDir || path.join(dataDir(), "assets");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("asset registry must be a real directory");
  return fs.realpathSync(dir);
}

function publicReference(record) {
  const { storage_path, ...reference } = record;
  return reference;
}

export async function registerMediaAsset({
  filename, subfolder = "", owner = "system", jobId = null, agentId = null,
  sensitivity = "private", provenance = {}, assetRoot, registryDir, allowedKinds,
} = {}) {
  if (typeof owner !== "string" || !owner.trim() || owner.length > 128)
    throw new Error("asset owner is required");
  if (!SENSITIVITY.has(sensitivity)) throw new Error("asset sensitivity is invalid");
  for (const [name, value, max] of [["jobId", jobId, 128], ["agentId", agentId, 80]]) {
    if (value !== null && (typeof value !== "string" || !value.trim() || value.length > max))
      throw new Error(`asset ${name} is invalid`);
  }
  const located = locateMedia({ filename, subfolder, assetRoot, allowedKinds });
  const digest = await sha256File(located.target);
  const after = fs.lstatSync(located.target);
  if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1 ||
      after.dev !== located.dev || after.ino !== located.ino ||
      after.size !== located.size || after.mtimeMs !== located.mtimeMs)
    throw new Error("asset changed while its digest was being computed");
  const assetId = crypto.randomUUID();
  const reference = {
    asset_version: "asset-reference/1",
    asset_id: assetId,
    sha256: digest,
    media_type: located.mime,
    size_bytes: located.size,
    storage_uri: `/api/assets/${assetId}/content`,
    created_at: new Date().toISOString(),
    owner: owner.trim(),
    job_id: jobId,
    agent_id: agentId,
    sensitivity,
    provenance: safeProvenance(provenance),
  };
  const record = { ...reference, storage_path: located.target };
  const dir = registryRoot(registryDir);
  const destination = path.join(dir, `${assetId}.json`);
  const temporary = path.join(dir, `.${assetId}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, destination);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  return reference;
}

export async function registerImageAsset(options = {}) {
  return registerMediaAsset({ ...options, allowedKinds: ["image"] });
}

export async function registerAudioAsset(options = {}) {
  return registerMediaAsset({ ...options, allowedKinds: ["audio"] });
}

export async function registerVideoAsset(options = {}) {
  return registerMediaAsset({ ...options, allowedKinds: ["video"] });
}

function validRfc3339DateTime(value) {
  if (typeof value !== "string") return false;
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(?:[Zz]|([+-])([0-9]{2}):([0-9]{2}))$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] ||
      hour > 23 || minute > 59 || second > 59) return false;
  if (offsetHourText !== undefined &&
      (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

function validAssetRecord(record, assetId) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const allowed = new Set([
    "asset_version", "asset_id", "sha256", "media_type", "size_bytes",
    "storage_uri", "created_at", "owner", "job_id", "agent_id",
    "sensitivity", "provenance", "storage_path",
  ]);
  if (Object.keys(record).some(key => !allowed.has(key))) return false;
  if (record.asset_version !== "asset-reference/1" || record.asset_id !== assetId) return false;
  if (!/^[a-f0-9]{64}$/.test(record.sha256 || "")) return false;
  if (![...MIME.values()].some(media => media.mime === record.media_type)) return false;
  if (!Number.isSafeInteger(record.size_bytes) || record.size_bytes < 0 || record.size_bytes > maxAssetBytes()) return false;
  if (typeof record.storage_uri !== "string" || record.storage_uri.length < 1 || record.storage_uri.length > 2048) return false;
  if (!validRfc3339DateTime(record.created_at)) return false;
  if (typeof record.owner !== "string" || !record.owner.trim() || record.owner.length > 128) return false;
  if (record.job_id !== null && record.job_id !== undefined &&
      (typeof record.job_id !== "string" || !record.job_id.trim() || record.job_id.length > 128)) return false;
  if (record.agent_id !== null && record.agent_id !== undefined &&
      (typeof record.agent_id !== "string" || !record.agent_id.trim() || record.agent_id.length > 80)) return false;
  if (!SENSITIVITY.has(record.sensitivity)) return false;
  if (record.provenance !== undefined &&
      (!record.provenance || typeof record.provenance !== "object" ||
       Array.isArray(record.provenance) || Object.keys(record.provenance).length > 32)) return false;
  for (const [key, value] of Object.entries(record.provenance || {})) {
    if (!key || key.length > 64 || SECRET_KEY.test(key)) return false;
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) return false;
    if (typeof value === "number" && !Number.isFinite(value)) return false;
  }
  if (typeof record.storage_path !== "string" || !path.isAbsolute(record.storage_path)) return false;
  return true;
}

export function readAssetReference(assetId, { registryDir } = {}) {
  if (!validUuid(assetId)) return null;
  let file;
  try {
    file = path.join(registryRoot(registryDir), `${assetId}.json`);
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return null;
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!validAssetRecord(record, assetId)) return null;
    return publicReference(record);
  } catch {
    return null;
  }
}

function readBoundedAsset(file, expectedSize, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 ||
        before.size !== expectedSize || before.size < 1 || before.size > maxBytes) return null;
    const content = Buffer.allocUnsafe(expectedSize);
    let offset = 0;
    while (offset < expectedSize) {
      const count = fs.readSync(fd, content, offset, expectedSize - offset, offset);
      if (count <= 0) return null;
      offset += count;
    }
    const extra = Buffer.alloc(1);
    if (fs.readSync(fd, extra, 0, 1, expectedSize) !== 0) return null;
    const after = fs.fstatSync(fd);
    if (!after.isFile() || after.nlink !== 1 ||
        after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs) return null;
    return { content, stat: before };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export async function verifyAssetContent(assetId, { registryDir, assetRoot } = {}) {
  if (!validUuid(assetId)) return null;
  let record;
  try {
    const file = path.join(registryRoot(registryDir), `${assetId}.json`);
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return null;
    record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!validAssetRecord(record, assetId)) return null;
    const root = fs.realpathSync(assetRoot || process.env.OUTPUT_DIR || "/output");
    const target = record.storage_path;
    if (typeof target !== "string" || !path.isAbsolute(target)) return null;
    const real = fs.realpathSync(target);
    const rel = path.relative(root, real);
    if (!rel || rel.startsWith(".." + path.sep) || rel === ".." || path.isAbsolute(rel)) return null;
    const fileStat = fs.lstatSync(target);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1 ||
        fileStat.size !== record.size_bytes || fileStat.size > maxAssetBytes()) return null;
    // Read exactly the recorded size from one open descriptor. A concurrent
    // growth cannot force an unbounded allocation or change the bytes served.
    const read = readBoundedAsset(real, record.size_bytes, maxAssetBytes());
    if (!read) return null;
    const content = read.content;
    if (!hasMediaSignatureBytes(content.subarray(0, 16), record.media_type)) return null;
    const digest = crypto.createHash("sha256").update(content).digest("hex");
    if (digest !== record.sha256) return null;
    const after = fs.lstatSync(target);
    if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1 ||
        after.dev !== read.stat.dev || after.ino !== read.stat.ino ||
        after.size !== read.stat.size || after.mtimeMs !== read.stat.mtimeMs) return null;
    return { reference: publicReference(record), content };
  } catch {
    return null;
  }
}
