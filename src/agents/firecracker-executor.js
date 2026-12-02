import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { access, chmod, chown, copyFile, lstat, mkdir, open, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import http from "node:http";
import net from "node:net";
import { chatRoute } from "../llm/router.js";
import path from "node:path";

const REQUEST_SCHEMA = "avrone-i2.grok-dispatch-request/v1";
const RESPONSE_SCHEMA = "avrone-i2.grok-dispatch-response/v1";
const GUEST_AGENT_ID = "grok-researcher";
const GUEST_VSOCK_PORT = 52;
const GUEST_BROKER_PORT = 53;
const MAX_RESPONSE_BYTES = 140_000;
const VERSION_RE = /(?:Firecracker|jailer)\s+v?(\d+\.\d+\.\d+)/i;
const FIRECRACKER_IDENTITY_POOL_SIZE = 4096;

export function createFirecrackerIdentityAllocator(poolSize = FIRECRACKER_IDENTITY_POOL_SIZE) {
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 65_536)
    throw new RangeError("Firecracker identity pool size must be 1-65536");
  const active = new Set();
  return (uidBase, gidBase, taskId) => {
    const uidEnd = Number.isSafeInteger(uidBase) ? uidBase + poolSize - 1 : Infinity;
    const gidEnd = Number.isSafeInteger(gidBase) ? gidBase + poolSize - 1 : Infinity;
    const uidIncludesNobody = Number.isSafeInteger(uidBase) && uidBase <= 65_534 && uidEnd >= 65_534;
    const gidIncludesNobody = Number.isSafeInteger(gidBase) && gidBase <= 65_534 && gidEnd >= 65_534;
    if (!Number.isSafeInteger(uidBase) || !Number.isSafeInteger(gidBase) ||
        uidBase < 100_000 || gidBase < 100_000 || uidEnd > 2_000_000_000 ||
        gidEnd > 2_000_000_000 || uidIncludesNobody || gidIncludesNobody)
      throw new TypeError("Firecracker UID/GID bases must define reserved subordinate ranges of 4096 IDs each (base >=100000).");
    if (typeof taskId !== "string" || !taskId.trim() || taskId.length > 128)
      throw new TypeError("Firecracker identity allocation requires a non-empty task ID");
    const seed = createHash("sha256").update(taskId).update(randomUUID()).digest().readUInt32BE(0) % poolSize;
    for (let offset = 0; offset < poolSize; offset++) {
      const slot = (seed + offset) % poolSize;
      if (active.has(slot)) continue;
      active.add(slot);
      let released = false;
      return {
        uid: uidBase + slot,
        gid: gidBase + slot,
        release() {
          if (released) return;
          released = true;
          active.delete(slot);
        }
      };
    }
    throw Object.assign(new Error("no free per-task Firecracker jailer identity remains"), {
      code: "FIRECRACKER_IDENTITY_POOL_EXHAUSTED"
    });
  };
}

function hashMatches(actual, expected) {
  return typeof expected === "string" && /^[a-f0-9]{64}$/i.test(expected) &&
    actual.toLowerCase() === expected.toLowerCase();
}

async function sha256File(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

async function assertStaticElf(filename, label) {
  const handle = await open(filename, "r");
  try {
    const ident = Buffer.alloc(16);
    const first = await handle.read(ident, 0, ident.length, 0);
    if (first.bytesRead !== ident.length || ident.subarray(0, 4).toString("hex") !== "7f454c46")
      throw new Error(label + " is not an ELF executable");
    const elfClass = ident[4];
    const endian = ident[5];
    if (![1, 2].includes(elfClass) || ![1, 2].includes(endian))
      throw new Error(label + " has an unsupported ELF format");
    const header = Buffer.alloc(elfClass === 2 ? 64 : 52);
    const readHeader = await handle.read(header, 0, header.length, 0);
    if (readHeader.bytesRead !== header.length) throw new Error(label + " ELF header is truncated");
    const le = endian === 1;
    const phoffBig = elfClass === 2
      ? (le ? header.readBigUInt64LE(32) : header.readBigUInt64BE(32))
      : BigInt(le ? header.readUInt32LE(28) : header.readUInt32BE(28));
    if (phoffBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(label + " ELF program header offset is invalid");
    const phoff = Number(phoffBig);
    const phentsize = le ? header.readUInt16LE(elfClass === 2 ? 54 : 42) : header.readUInt16BE(elfClass === 2 ? 54 : 42);
    const phnum = le ? header.readUInt16LE(elfClass === 2 ? 56 : 44) : header.readUInt16BE(elfClass === 2 ? 56 : 44);
    if (!phnum || phnum > 1024 || phentsize < (elfClass === 2 ? 56 : 32))
      throw new Error(label + " ELF program header table is invalid");
    const table = Buffer.alloc(phentsize * phnum);
    const readTable = await handle.read(table, 0, table.length, phoff);
    if (readTable.bytesRead !== table.length) throw new Error(label + " ELF program header table is truncated");
    for (let index = 0; index < phnum; index++) {
      const offset = index * phentsize;
      const type = le ? table.readUInt32LE(offset) : table.readUInt32BE(offset);
      if (type === 3) throw new Error(label + " is dynamically linked; Firecracker requires a static build");
    }
    return true;
  } finally {
    await handle.close();
  }
}

async function assertTrustedFile(filename, expectedHash, label, executable = false) {
  if (!filename || !path.isAbsolute(filename)) throw new Error(label + " path must be absolute");
  const resolved = await realpath(filename);
  if (resolved !== filename) throw new Error(label + " path must not contain symlinks");
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(label + " must be a regular, non-symlink file");
  if (process.platform !== "win32" && (info.uid !== 0 || (info.mode & 0o022) !== 0))
    throw new Error(label + " must be root-owned and not group/world writable");
  if (executable && (info.mode & 0o111) === 0) throw new Error(label + " must be executable");
  const digest = await sha256File(filename);
  if (!hashMatches(digest, expectedHash)) throw new Error(label + " SHA-256 does not match the pinned manifest");
  return { path: resolved, sha256: digest, size: info.size };
}

async function executableVersion(filename, expectedVersion) {
  const output = await new Promise((resolve, reject) => {
    const child = spawn(filename, ["--version"], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } });
    let text = "";
    child.stdout.on("data", data => { if (text.length < 4096) text += data.toString(); });
    child.stderr.on("data", data => { if (text.length < 4096) text += data.toString(); });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(text) : reject(new Error("binary --version failed: " + filename)));
  });
  const match = output.match(VERSION_RE);
  if (!match || match[1] !== expectedVersion) throw new Error("Firecracker and jailer must match the pinned release " + expectedVersion);
  return match[1];
}

export async function inspectFirecrackerHost(env = process.env) {
  const missing = [
    "AVRONE_I2_FIRECRACKER_BIN", "AVRONE_I2_JAILER_BIN",
    "AVRONE_I2_FIRECRACKER_KERNEL", "AVRONE_I2_FIRECRACKER_ROOTFS",
    "AVRONE_I2_FIRECRACKER_MANIFEST", "AVRONE_I2_FIRECRACKER_MANIFEST_SHA256",
    "AVRONE_I2_FIRECRACKER_BIN_SHA256", "AVRONE_I2_JAILER_BIN_SHA256",
    "AVRONE_I2_FIRECRACKER_KERNEL_SHA256", "AVRONE_I2_FIRECRACKER_ROOTFS_SHA256",
    "AVRONE_I2_FIRECRACKER_VERSION", "AVRONE_I2_FIRECRACKER_UID", "AVRONE_I2_FIRECRACKER_GID"
  ].filter(key => !env[key]);
  if (env.AVRONE_I2_EXECUTION_MODE !== "firecracker" || env.AVRONE_I2_FIRECRACKER_ENABLED !== "true") {
    return { ready: false, code: "FIRECRACKER_NOT_ENABLED", reason: "Firecracker mode is not explicitly enabled." };
  }
  if (missing.length) return { ready: false, code: "FIRECRACKER_CONFIG_MISSING", missing, reason: "Pinned Firecracker binaries, guest artifacts and identity are required." };
  if (process.platform !== "linux") return { ready: false, code: "FIRECRACKER_LINUX_REQUIRED", reason: "Firecracker requires a Linux KVM host." };
  if (typeof process.getuid !== "function" || process.getuid() !== 0)
    return { ready: false, code: "FIRECRACKER_ROOT_REQUIRED", reason: "The host supervisor must have the required privileges to invoke jailer and manage KVM/cgroups." };
  const uid = Number(env.AVRONE_I2_FIRECRACKER_UID), gid = Number(env.AVRONE_I2_FIRECRACKER_GID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 100_000 || gid < 100_000 ||
      uid + FIRECRACKER_IDENTITY_POOL_SIZE - 1 > 2_000_000_000 ||
      gid + FIRECRACKER_IDENTITY_POOL_SIZE - 1 > 2_000_000_000)
    return { ready: false, code: "FIRECRACKER_IDENTITY_INVALID", reason: "Firecracker requires reserved subordinate UID/GID ranges of 4096 IDs each (base >=100000)." };
  try {
    const kvm = await lstat("/dev/kvm");
    if (!kvm.isCharacterDevice()) throw new Error("/dev/kvm is not a character device");
    await access("/dev/kvm", 6);
    const vhostVsock = await lstat("/dev/vhost-vsock");
    if (!vhostVsock.isCharacterDevice()) throw new Error("/dev/vhost-vsock is not a character device; host CONFIG_VHOST_VSOCK is required");
    await access("/dev/vhost-vsock", 6);
    const requiredControllers = ["cpu", "memory", "pids"];
    const controllers = (await readFile("/sys/fs/cgroup/cgroup.controllers", "utf8")).trim().split(/\s+/);
    const missingControllers = requiredControllers.filter(name => !controllers.includes(name));
    if (missingControllers.length) throw new Error("cgroup-v2 controllers missing: " + missingControllers.join(", "));
    const rootEnabled = (await readFile("/sys/fs/cgroup/cgroup.subtree_control", "utf8")).trim().split(/\s+/).filter(Boolean);
    const missingRootEnabled = requiredControllers.filter(name => !rootEnabled.includes(name));
    if (missingRootEnabled.length) throw new Error("cgroup-v2 controllers are not enabled for children at the root: " + missingRootEnabled.join(", "));
    const parentCgroup = env.AVRONE_I2_FIRECRACKER_PARENT_CGROUP || "avrone-i2";
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(parentCgroup))
      throw new Error("Firecracker parent cgroup must be one safe path component");
    const parentPath = path.join("/sys/fs/cgroup", parentCgroup);
    const parentInfo = await lstat(parentPath);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || parentInfo.uid !== 0 || (parentInfo.mode & 0o022) !== 0)
      throw new Error("Firecracker parent cgroup must exist and be root-owned/non-writable");
    const parentControllers = (await readFile(path.join(parentPath, "cgroup.controllers"), "utf8")).trim().split(/\s+/).filter(Boolean);
    const missingParentControllers = requiredControllers.filter(name => !parentControllers.includes(name));
    if (missingParentControllers.length) throw new Error("Firecracker parent cgroup lacks controllers: " + missingParentControllers.join(", "));
    const parentEnabled = (await readFile(path.join(parentPath, "cgroup.subtree_control"), "utf8")).trim().split(/\s+/).filter(Boolean);
    const missingParentEnabled = requiredControllers.filter(name => !parentEnabled.includes(name));
    if (missingParentEnabled.length) throw new Error("Firecracker parent cgroup has not enabled child controllers: " + missingParentEnabled.join(", "));
    const manifestFile = await assertTrustedFile(env.AVRONE_I2_FIRECRACKER_MANIFEST, env.AVRONE_I2_FIRECRACKER_MANIFEST_SHA256, "guest manifest");
    const manifest = JSON.parse(await readFile(manifestFile.path, "utf8"));
    if (manifest.schema !== "avrone-i2.firecracker-guest-image/v1" ||
        manifest.firecracker_version !== env.AVRONE_I2_FIRECRACKER_VERSION ||
        manifest.architecture !== process.arch ||
        manifest.firecracker_static_build !== true ||
        manifest.guest_vsock_support !== true ||
        !/^[a-f0-9]{64}$/i.test(manifest.guest_kernel_config_sha256 || "") ||
        manifest.guest_worker?.path !== "/usr/local/sbin/avrone-i2-vsock-worker" ||
        manifest.guest_worker?.statically_pinned !== true ||
        !/^[a-f0-9]{64}$/i.test(manifest.guest_worker?.sha256 || "")) {
      throw new Error("guest image manifest does not match the required Firecracker guest contract");
    }
    const firecracker = await assertTrustedFile(env.AVRONE_I2_FIRECRACKER_BIN, env.AVRONE_I2_FIRECRACKER_BIN_SHA256, "Firecracker binary", true);
    const jailer = await assertTrustedFile(env.AVRONE_I2_JAILER_BIN, env.AVRONE_I2_JAILER_BIN_SHA256, "Firecracker jailer", true);
    const kernel = await assertTrustedFile(env.AVRONE_I2_FIRECRACKER_KERNEL, env.AVRONE_I2_FIRECRACKER_KERNEL_SHA256, "guest kernel");
    const rootfs = await assertTrustedFile(env.AVRONE_I2_FIRECRACKER_ROOTFS, env.AVRONE_I2_FIRECRACKER_ROOTFS_SHA256, "guest rootfs");
    await Promise.all([
      executableVersion(firecracker.path, env.AVRONE_I2_FIRECRACKER_VERSION),
      executableVersion(jailer.path, env.AVRONE_I2_FIRECRACKER_VERSION)
    ]);
    await Promise.all([
      assertStaticElf(firecracker.path, "Firecracker binary"),
      assertStaticElf(jailer.path, "Firecracker jailer")
    ]);
    if (manifest.kernel_sha256 !== kernel.sha256 || manifest.rootfs_sha256 !== rootfs.sha256)
      throw new Error("kernel/rootfs hashes do not match the pinned guest image manifest");
    return {
      ready: true,
      code: "FIRECRACKER_HOST_READY",
      uid, gid,
      parent_cgroup: parentCgroup,
      version: env.AVRONE_I2_FIRECRACKER_VERSION,
      architecture: process.arch,
      guest_worker_sha256: manifest.guest_worker.sha256,
      assets: { firecracker, jailer, kernel, rootfs, manifest: manifestFile },
      reason: "Pinned Firecracker/jailer binaries, KVM, dedicated identity and guest image manifest passed preflight."
    };
  } catch (error) {
    return { ready: false, code: "FIRECRACKER_PREFLIGHT_FAILED", reason: String(error.message || error).slice(0, 500) };
  }
}

export function buildJailerArgs({
  id, firecrackerBin, jailRootBase, uid, gid, apiSocket = "/run/firecracker.socket",
  parentCgroup = "avrone-i2", memoryMiB = 1536, memoryOverheadMiB = 512, pids = 128, vcpus = 1
}) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new TypeError("VM id must be a UUID");
  if (![uid, gid, memoryMiB, memoryOverheadMiB, pids, vcpus].every(Number.isInteger)) throw new TypeError("jailer resource values must be integers");
  if (uid < 100_000 || gid < 100_000 || memoryMiB < 256 || memoryMiB > 4096 || memoryOverheadMiB < 256 || memoryOverheadMiB > 1024 || pids < 32 || pids > 512 || vcpus !== 1)
    throw new RangeError("VM identity or resource limit is outside the approved profile");
  if (typeof jailRootBase !== "string" || !path.isAbsolute(jailRootBase) || jailRootBase.includes("..")) throw new TypeError("jailer base must be absolute and traversal-free");
  if (typeof parentCgroup !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(parentCgroup)) throw new TypeError("parent cgroup must be a safe single path component");
  if (!apiSocket.startsWith("/") || apiSocket.includes("..")) throw new TypeError("API socket path must be an absolute in-jail path");
  const cpuPeriod = 100_000;
  const cpuQuota = vcpus * cpuPeriod;
  return [
    "--id", id,
    "--exec-file", firecrackerBin,
    "--uid", String(uid),
    "--gid", String(gid),
    "--chroot-base-dir", jailRootBase,
    "--cgroup-version", "2",
    "--parent-cgroup", parentCgroup,
    "--cgroup", "memory.max=" + (memoryMiB + memoryOverheadMiB) * 1024 * 1024,
    "--cgroup", "pids.max=" + pids,
    "--cgroup", "cpu.max=" + cpuQuota + " " + cpuPeriod,
    "--resource-limit", "no-file=1024",
    "--new-pid-ns",
    "--",
    "--api-sock", apiSocket
  ];
}

export function buildFirecrackerConfig({ kernelPath = "/vmlinux", rootfsPath = "/rootfs.ext4", vsockPath = "/run/avrone-vsock.sock", guestCid = 3, memoryMiB = 1536, vcpus = 1 } = {}) {
  if (![kernelPath, rootfsPath, vsockPath].every(value => typeof value === "string" && value.startsWith("/") && !value.includes("..")))
    throw new TypeError("Firecracker jail paths must be absolute and traversal-free");
  if (!Number.isInteger(guestCid) || guestCid < 3 || guestCid > 2_000_000_000) throw new RangeError("invalid guest CID");
  return [
    { method: "PUT", path: "/machine-config", body: { vcpu_count: vcpus, mem_size_mib: memoryMiB, smt: false } },
    { method: "PUT", path: "/boot-source", body: { kernel_image_path: kernelPath, boot_args: "reboot=k panic=1 pci=off root=/dev/vda rootfstype=ext4 rootwait ro 8250.nr_uarts=0 quiet loglevel=1" } },
    { method: "PUT", path: "/drives/rootfs", body: { drive_id: "rootfs", path_on_host: rootfsPath, is_root_device: true, is_read_only: false } },
    { method: "PUT", path: "/vsock", body: { guest_cid: guestCid, uds_path: vsockPath } },
    { method: "PUT", path: "/actions", body: { action_type: "InstanceStart" } }
  ];
}

function apiRequest(socketPath, method, urlPath, body, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      socketPath, path: urlPath, method, agent: false, timeout: timeoutMs,
      headers: data ? { "content-type": "application/json", "content-length": data.length } : {}
    }, response => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { if (raw.length < 16_384) raw += chunk; });
      response.on("end", () => {
        if (response.statusCode < 200 || response.statusCode >= 300)
          return reject(new Error("Firecracker API " + method + " " + urlPath + " returned HTTP " + response.statusCode + ": " + raw.slice(0, 300)));
        resolve(raw ? JSON.parse(raw) : {});
      });
    });
    req.on("timeout", () => req.destroy(new Error("Firecracker API request timed out")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function allowedUrl(raw, domains) {
  let url;
  try { url = new URL(String(raw)); } catch { return false; }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return url.protocol === "https:" && !url.username && !url.password &&
    (!url.port || url.port === "443") &&
    domains.some(domain => host === domain || host.endsWith("." + domain));
}

function createGuestBroker({ tools, domains, signal, captured, maxResults = 10 }) {
  const search = tools.find(tool => tool.name === "web.search");
  const scrape = tools.find(tool => tool.name === "web.scrape");
  if (!search || !scrape) throw new Error("Firecracker guest broker requires web.search and web.scrape host adapters");
  const toolDefinitions = [
    { name: "web.search", description: "Search public web sources within this task's domain allowlist.", parameters: search.parameters },
    { name: "web.scrape", description: "Read an HTTPS page within this task's domain allowlist.", parameters: scrape.parameters }
  ];
  async function handle(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.op !== "string")
      throw new Error("guest broker request must be an object with an operation");
    if (signal?.aborted) throw signal.reason || new Error("guest task canceled");
    if (payload.op === "model.chat") {
      if (!Array.isArray(payload.messages) || payload.messages.length < 2 || payload.messages.length > 40 ||
          JSON.stringify(payload.messages).length > 100_000 ||
          payload.messages.some((message, index) => !message || typeof message !== "object" || Array.isArray(message) ||
            !["system", "user", "assistant", "tool"].includes(message.role) ||
            (message.role === "system" && index !== 0)))
        throw new Error("guest model context exceeds the broker contract");
      return { message: await chatRoute(payload.messages, toolDefinitions, { mode: "chat", signal }) };
    }
    if (payload.op === "web.search") {
      const query = typeof payload.args?.query === "string" ? payload.args.query.trim().slice(0, 400) : "";
      if (!query) return { error: "query required" };
      const response = await search.run({ query, limit: Math.max(1, Math.min(10, Number(payload.args?.limit) || 8)) }, { signal });
      if (response?.error) return response;
      return {
        engine: String(response?.engine || "host-netguard"),
        query,
        results: (Array.isArray(response?.results) ? response.results : [])
          .filter(item => allowedUrl(item?.url, domains))
          .slice(0, Math.max(1, Math.min(10, maxResults)))
          .map(item => ({ title: String(item.title || "").slice(0, 512), url: item.url, snippet: String(item.snippet || "").slice(0, 1200) }))
      };
    }
    if (payload.op === "web.scrape") {
      const url = payload.args?.url;
      if (!allowedUrl(url, domains)) return { error: "URL is outside this task's HTTPS domain allowlist" };
      if (captured.size >= maxResults) return { error: "task reached its maximum number of captured sources" };
      const response = await scrape.run({
        url,
        find: typeof payload.args?.find === "string" ? payload.args.find.slice(0, 200) : undefined,
        maxChars: 10_000
      }, { signal, allowHost: host => domains.some(domain => host === domain || host.endsWith("." + domain)) });
      if (response?.error) return response;
      if (!Number.isInteger(response?.status) || response.status < 200 || response.status >= 300 ||
          !allowedUrl(response.url || url, domains))
        return { error: "source page did not return a successful, allowlisted HTTPS response" };
      const sourceUrl = response.url || url;
      const title = String(response.title || "").slice(0, 512);
      const content = String(response.text || "").trim().slice(0, 10_000);
      if (content) captured.set(sourceUrl, { url: sourceUrl, title, content });
      return {
        status: response.status,
        url: sourceUrl,
        title,
        description: String(response.description || "").slice(0, 1000),
        headings: Array.isArray(response.headings) ? response.headings.slice(0, 20) : [],
        text: content,
        truncated: Boolean(response.truncated)
      };
    }
    throw new Error("guest broker operation is not allowed");
  }

  return {
    async listen(socketPath, identity, signal) {
      if (!Number.isInteger(identity?.uid) || !Number.isInteger(identity?.gid))
        throw new TypeError("Firecracker broker requires an explicit jailer UID/GID");
      if (signal?.aborted) throw signal.reason || new Error("Firecracker task canceled");
      await rm(socketPath, { force: true }).catch(() => {});
      const sockets = new Set();
      const server = net.createServer(socket => {
        sockets.add(socket);
        let buffer = Buffer.alloc(0);
        let settled = false;
        const timer = setTimeout(() => { settled = true; socket.destroy(); }, 40_000);
        socket.on("data", async chunk => {
          if (settled) return;
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length > 32_000) {
            settled = true;
            clearTimeout(timer);
            socket.end(JSON.stringify({ error: "broker request exceeds 32 KB" }) + "\n");
            return;
          }
          const index = buffer.indexOf(10);
          if (index < 0) return;
          settled = true;
          clearTimeout(timer);
          try {
            const request = JSON.parse(buffer.subarray(0, index).toString("utf8"));
            const result = await handle(request);
            const response = JSON.stringify(result);
            if (Buffer.byteLength(response) > 32_000) throw new Error("broker response exceeds 32 KB");
            if (!signal?.aborted && !socket.destroyed) socket.end(response + "\n");
          } catch (error) {
            if (!socket.destroyed)
              socket.end(JSON.stringify({ error: String(error?.message || error).slice(0, 400) }) + "\n");
          }
        });
        socket.on("error", () => clearTimeout(timer));
        socket.on("close", () => {
          clearTimeout(timer);
          sockets.delete(socket);
        });
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      try {
        await chown(socketPath, identity.uid, identity.gid);
        await chmod(socketPath, 0o600);
      } catch (error) {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(() => resolve()));
        await rm(socketPath, { force: true }).catch(() => {});
        throw error;
      }
      let stopping;
      const stop = () => {
        if (stopping) return stopping;
        stopping = new Promise(resolve => {
          for (const socket of sockets) socket.destroy();
          if (server.listening) server.close(() => resolve());
          else resolve();
        }).finally(async () => {
          signal?.removeEventListener("abort", onAbort);
          await rm(socketPath, { force: true }).catch(() => {});
        });
        return stopping;
      };
      const onAbort = () => { void stop(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) await stop();
      return stop;
    }
  };
}

function readSocketLine(socket, maximum = MAX_RESPONSE_BYTES, timeoutMs = 35_000) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("Firecracker guest response timed out")), timeoutMs);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maximum) return finish(new Error("Firecracker guest response exceeded the output limit"));
      const index = buffer.indexOf(10);
      if (index >= 0) finish(null, buffer.subarray(0, index).toString("utf8"));
    };
    const onError = error => finish(error);
    const onClose = () => finish(new Error("Firecracker guest channel closed before a complete response"));
    function finish(error, value) {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      error ? reject(error) : resolve(value);
    }
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

export async function connectFirecrackerGuestChannel({
  socketPath, netImpl = net, signal, port = GUEST_VSOCK_PORT,
  startupTimeoutMs = 12_000, attemptTimeoutMs = 1000, retryDelayMs = 200
} = {}) {
  if (!socketPath || !path.isAbsolute(socketPath))
    throw new TypeError("Firecracker vsock path must be absolute");
  const deadline = Date.now() + Math.max(1000, startupTimeoutMs);
  let lastError = null;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason || new Error("Firecracker guest connection canceled");
    const socket = netImpl.createConnection({ path: socketPath });
    const onAbort = () => socket.destroy(signal.reason || new Error("Firecracker guest connection canceled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error("Firecracker vsock connect attempt timed out"));
        }, attemptTimeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          socket.off("connect", onConnect);
          socket.off("error", onError);
        };
        const onConnect = () => { cleanup(); resolve(); };
        const onError = error => { cleanup(); reject(error); };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
      socket.write("CONNECT " + port + "\n");
      const ack = await readSocketLine(socket, 256, attemptTimeoutMs);
      if (!/^OK \d+$/.test(ack))
        throw new Error("Firecracker did not acknowledge guest port " + port);
      return socket;
    } catch (error) {
      socket.destroy();
      if (signal?.aborted) throw signal.reason || error;
      lastError = error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    const waitMs = Math.min(retryDelayMs, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  throw new Error("Firecracker guest service did not become ready on vsock port " + port +
    " within " + startupTimeoutMs + " ms" +
    (lastError ? ": " + String(lastError.message || lastError) : ""));
}

async function waitForPath(socketPath, child, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Firecracker jailer exited before creating its API socket");
    try { await access(socketPath); return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Firecracker API socket was not created before the startup deadline");
}

async function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null) return true;
  return Promise.race([
    new Promise(resolve => child.once("exit", () => resolve(true))),
    new Promise(resolve => setTimeout(() => resolve(false), timeoutMs))
  ]);
}

async function terminateChild(child, timeoutMs = 3000) {
  if (child.exitCode !== null) return;
  if (!child.killed) child.kill("SIGTERM");
  if (await waitForChildExit(child, timeoutMs)) return;
  child.kill("SIGKILL");
  if (!(await waitForChildExit(child, 2000)))
    throw Object.assign(new Error("Firecracker jailer did not exit after SIGKILL"), { code: "FIRECRACKER_PROCESS_STUCK" });
}

export function createFirecrackerDriver({
  env = process.env,
  spawnImpl = spawn,
  netImpl = net,
  httpApi = apiRequest
} = {}) {
  return {
    async run(request, { signal, identity, hostStatus, broker } = {}) {
      const id = randomUUID();
      const jailRootBase = env.AVRONE_I2_FIRECRACKER_JAIL_BASE || "/run/avrone-fc";
      if (!path.isAbsolute(jailRootBase) || jailRootBase.includes("..")) throw new Error("Firecracker jail base must be an absolute traversal-free path");
      await mkdir(jailRootBase, { recursive: true, mode: 0o700 });
      const jailBaseInfo = await lstat(jailRootBase);
      if (!jailBaseInfo.isDirectory() || jailBaseInfo.isSymbolicLink() || (process.platform !== "win32" && (jailBaseInfo.uid !== 0 || (jailBaseInfo.mode & 0o022) !== 0)))
        throw new Error("Firecracker jail base must be a root-owned, non-writable directory");
      await chmod(jailRootBase, 0o700);
      const binaryName = path.basename(hostStatus.assets.firecracker.path);
      const jailRoot = path.join(jailRootBase, binaryName, id, "root");
      const runDir = path.join(jailRoot, "run");
      const apiPath = "/run/firecracker.socket";
      const apiSocket = path.join(jailRoot, apiPath.slice(1));
      const vsockPath = path.join(runDir, "avrone-vsock.sock");
      const vsockPathInJail = "/run/avrone-vsock.sock";
      const kernelInJail = path.join(jailRoot, "vmlinux");
      const rootfsInJail = path.join(jailRoot, "rootfs.ext4");
      const cgroupPath = path.join("/sys/fs/cgroup", hostStatus.parent_cgroup, id);
      let child;
      let guestSocket;
      let stopBroker;
      try {
        await mkdir(runDir, { recursive: true, mode: 0o700 });
        await copyFile(hostStatus.assets.kernel.path, kernelInJail);
        await copyFile(hostStatus.assets.rootfs.path, rootfsInJail);
        await Promise.all([chmod(kernelInJail, 0o400), chmod(rootfsInJail, 0o600)]);
        await Promise.all([chown(kernelInJail, identity.uid, identity.gid), chown(rootfsInJail, identity.uid, identity.gid), chown(runDir, identity.uid, identity.gid)]);
        const jailerArgs = buildJailerArgs({
          id, firecrackerBin: hostStatus.assets.firecracker.path, jailRootBase,
          uid: identity.uid, gid: identity.gid, apiSocket: apiPath,
          parentCgroup: hostStatus.parent_cgroup,
          memoryMiB: identity.memoryMiB, memoryOverheadMiB: identity.memoryOverheadMiB, pids: identity.pids, vcpus: 1
        });
        child = spawnImpl(hostStatus.assets.jailer.path, jailerArgs, {
          cwd: jailRootBase,
          env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
          stdio: ["ignore", "ignore", "pipe"]
        });
        let stderr = "";
        child.stderr?.on("data", chunk => { if (stderr.length < 8192) stderr += chunk.toString(); });
        await waitForPath(apiSocket, child);
        stopBroker = await broker.listen(vsockPath + "_" + GUEST_BROKER_PORT, identity, signal);
        for (const operation of buildFirecrackerConfig({ vsockPath: vsockPathInJail, memoryMiB: identity.memoryMiB, vcpus: 1 })) {
          await httpApi(apiSocket, operation.method, operation.path, operation.body);
        }
        if (signal?.aborted) throw signal.reason || new Error("microVM execution canceled");
        guestSocket = await connectFirecrackerGuestChannel({
          socketPath: vsockPath,
          netImpl,
          signal,
          port: GUEST_VSOCK_PORT,
          startupTimeoutMs: 12_000,
          attemptTimeoutMs: 1000,
          retryDelayMs: 200
        });
        guestSocket.write(JSON.stringify(request) + "\n");
        const abortResponse = () => guestSocket.destroy(signal.reason || new Error("microVM task canceled"));
        signal?.addEventListener("abort", abortResponse, { once: true });
        const line = await readSocketLine(guestSocket, MAX_RESPONSE_BYTES, request.max_duration_seconds * 1000 + 5000).finally(() => signal?.removeEventListener("abort", abortResponse));
        let result;
        try { result = JSON.parse(line); } catch { throw new Error("Firecracker guest returned invalid JSON"); }
        if (!result || result.schema !== "avrone-i2.firecracker-guest-ack/v1" ||
            result.task_id !== request.task_id || result.status !== "completed" ||
            result.agent_id !== GUEST_AGENT_ID) {
          throw new Error("Firecracker guest acknowledgement failed the AVRONE-I2 identity contract");
        }
        return { ok: true, task_id: request.task_id };
      } finally {
        guestSocket?.destroy();
        let cleanupFailure = null;
        try { await stopBroker?.(); } catch (error) { cleanupFailure ||= error; }
        if (child) {
          try { await terminateChild(child); } catch (error) { cleanupFailure ||= error; }
        }
        try {
          await rmdir(cgroupPath);
        } catch (error) {
          if (error.code !== "ENOENT") cleanupFailure ||= Object.assign(
            new Error("Firecracker task cgroup cleanup failed: " + String(error.message || error)),
            { code: "FIRECRACKER_CGROUP_CLEANUP_FAILED" }
          );
        }
        try { await rm(path.join(jailRootBase, binaryName, id), { recursive: true, force: true }); }
        catch (error) { cleanupFailure ||= Object.assign(new Error("Firecracker jail cleanup failed: " + String(error.message || error)), { code: "FIRECRACKER_JAIL_CLEANUP_FAILED" }); }
        if (cleanupFailure) throw cleanupFailure;
      }
    }
  };
}

export function createFirecrackerExecutor({
  env = process.env, tools = [], driver = createFirecrackerDriver({ env }), inspect = inspectFirecrackerHost,
  identityAllocator = createFirecrackerIdentityAllocator()
} = {}) {
  async function status() {
    const hostStatus = await inspect(env);
    return {
      requested_mode: env.AVRONE_I2_EXECUTION_MODE || "host-process-restricted",
      active_mode: hostStatus.ready ? "firecracker" : null,
      ready: hostStatus.ready,
      microvm_executor_integrated: true,
      production_ready: false,
      isolation_boundary: hostStatus.ready ? "firecracker-jailer-kvm-vsock-no-guest-network" : "disabled",
      code: hostStatus.code || (hostStatus.ready ? "FIRECRACKER_HOST_READY" : "FIRECRACKER_NOT_READY"),
      reason: String(hostStatus.reason || "").slice(0, 500),
      version: hostStatus.version,
      architecture: hostStatus.architecture,
      uid_base: hostStatus.uid,
      gid_base: hostStatus.gid,
      guest_worker_sha256: hostStatus.guest_worker_sha256,
      assets: hostStatus.assets ? {
        firecracker: { sha256: hostStatus.assets.firecracker?.sha256 },
        jailer: { sha256: hostStatus.assets.jailer?.sha256 },
        kernel: { sha256: hostStatus.assets.kernel?.sha256 },
        rootfs: { sha256: hostStatus.assets.rootfs?.sha256 },
        manifest: { sha256: hostStatus.assets.manifest?.sha256 }
      } : null
    };
  }
  async function execute(request, { signal } = {}) {
    const errors = [];
    if (!request || request.schema !== REQUEST_SCHEMA) errors.push("unsupported AVRONE-I2 guest task schema");
    if (typeof request?.task_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(request.task_id)) errors.push("task_id invalid");
    if (typeof request?.objective !== "string" || request.objective.trim().length < 8 || request.objective.length > 4000) errors.push("objective invalid");
    const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;
    if (!Array.isArray(request?.allowed_domains) || !request.allowed_domains.length || request.allowed_domains.length > 100 ||
        request.allowed_domains.some(domain => typeof domain !== "string" || !domainPattern.test(domain)) ||
        new Set((request?.allowed_domains || []).map(domain => String(domain).toLowerCase())).size !== (request?.allowed_domains || []).length)
      errors.push("allowed_domains invalid");
    if (!Number.isInteger(request?.max_results) || request.max_results < 1 || request.max_results > 10) errors.push("max_results invalid");
    if (!Number.isInteger(request?.max_steps) || request.max_steps < 1 || request.max_steps > 500) errors.push("max_steps invalid");
    if (!Number.isInteger(request?.max_duration_seconds) || request.max_duration_seconds < 1 || request.max_duration_seconds > 30) errors.push("max_duration_seconds invalid");
    if (errors.length) throw new TypeError(errors.join("; "));
    if (signal?.aborted) throw signal.reason || new Error("microVM task canceled");
    const hostStatus = await inspect(env);
    if (!hostStatus.ready) throw Object.assign(new Error(hostStatus.reason), { code: hostStatus.code || "FIRECRACKER_NOT_READY" });
    const lease = identityAllocator(hostStatus.uid, hostStatus.gid, request.task_id);
    if (!lease || !Number.isInteger(lease.uid) || !Number.isInteger(lease.gid) || typeof lease.release !== "function")
      throw new TypeError("Firecracker identity allocator returned an invalid lease");
    const identity = {
      uid: lease.uid, gid: lease.gid,
      memoryMiB: Math.max(512, Math.min(4096, Number(env.AVRONE_I2_FIRECRACKER_MEMORY_MIB) || 1536)),
      memoryOverheadMiB: Math.floor(Math.max(256, Math.min(1024, Number(env.AVRONE_I2_FIRECRACKER_MEMORY_OVERHEAD_MIB) || 512))),
      pids: Math.max(32, Math.min(512, Number(env.AVRONE_I2_FIRECRACKER_PIDS) || 128))
    };
    try {
      const captured = new Map();
      const domains = request.allowed_domains.map(domain => domain.toLowerCase().replace(/\.$/, ""));
      const broker = createGuestBroker({ tools, domains, signal, captured, maxResults: request.max_results });
      const startedAt = new Date().toISOString();
      await driver.run(request, { signal, identity, hostStatus, broker });
      if (signal?.aborted) throw signal.reason || new Error("microVM task canceled");
      return {
        schema: RESPONSE_SCHEMA,
        task_id: request.task_id,
        status: "completed",
        agent_id: GUEST_AGENT_ID,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        results: [...captured.values()].slice(0, request.max_results)
      };
    } finally {
      lease.release();
    }
  }
  return { status, execute };
}
