// Outbound guard for every agent web tool: public internet only.
// Agents browsing the web must not be able to reach this stack's own services (ollama, the
// browser's CDP port, the Docker socket proxy), the host's LAN, or cloud metadata
// (169.254.169.254). Every hop is checked, redirects included, after DNS resolution.
// WEB_ALLOW_PRIVATE=true turns the guard off (local development, offline tests).
import dns from "node:dns/promises";
import net from "node:net";

// eight 16-bit groups of an IPv6 address (a trailing dotted IPv4 counts as two), or null
export function expandV6(v) {
  let s = String(v);
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) { const o = m[2].split(".").map(Number); if (o.some(x => x > 255)) return null; s = m[1] + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16); }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [], tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (parts.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...tail];
  if (all.length !== 8 || all.some(x => !/^[0-9a-f]{1,4}$/i.test(x))) return null;
  return all.map(x => parseInt(x, 16));
}

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const g = expandV6(ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, ""));
    if (!g) return true;
    const v4 = (h, l) => `${h >> 8}.${h & 255}.${l >> 8}.${l & 255}`;
    const zero = n => g.slice(0, n).every(x => x === 0);
    // round 64, probed locally: ::127.0.0.1, ::ffff:0:7f00:1, 2002:7f00:1:: (6to4) and Teredo passed the guard
    if (zero(5) && g[5] === 0xffff) return isPrivateIp(v4(g[6], g[7]));                  // ::ffff:a.b.c.d (mapped)
    if (zero(4) && g[4] === 0xffff && g[5] === 0) return isPrivateIp(v4(g[6], g[7]));    // ::ffff:0:a.b.c.d (SIIT)
    if (zero(6)) return true;                                                            // ::, ::1, ::a.b.c.d (IPv4-compatible, deprecated)
    if (g[0] === 0x2002) return isPrivateIp(v4(g[1], g[2]));                             // 6to4 carries an IPv4 address
    if (g[0] === 0x2001 && g[1] === 0) return true;                                      // Teredo tunnel
    if (g[0] === 0x2001 && g[1] === 0xdb8) return true;                                  // documentation
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
    if (g[0] === 0x64 && g[1] === 0xff9b) return true;                                   // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48)
    return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
  }
  return true;
}

export async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error("invalid url"); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error(`unsupported protocol ${u.protocol}`);
  if (u.username || u.password) throw new Error("credentials in URLs are not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  // small models invent placeholder hosts (example.com/edge_cases, mcp.example.com): say so plainly
  if (/(^|\.)(example\.(com|org|net)|test|invalid|example)$/i.test(host))
    throw new Error(`${host} is a placeholder domain, not a real site; use web.search to find a real URL first`);
  if (process.env.WEB_ALLOW_PRIVATE === "true") return u;
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)\.?$/i.test(host)) throw new Error(`${host} is a private address`);
  let addrs;
  if (net.isIP(host)) addrs = [host];
  else {
    // compose service names (ollama, browser…) and, seen live in CI 49710644718, names an agent made up
    // ("public-mcp-server"): say which, so the agent stops retrying a host that does not exist
    if (!host.includes(".")) throw new Error(`${host} is a private address: a bare name with no domain, not a public internet host. If you made it up, use web.search to find a real URL first`);
    try { addrs = (await dns.lookup(host, { all: true })).map(a => a.address); } catch { throw new Error(`cannot resolve ${host}`); }
  }
  if (!addrs.length || addrs.some(isPrivateIp)) throw new Error(`${host} resolves to a private address`);
  return u;
}

// fetch with the guard on every hop (max 5 redirects)
export async function guardedFetch(raw, init = {}) {
  let url = await assertPublicUrl(raw);
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetch(url, { ...init, redirect: "manual", signal: init.signal || AbortSignal.timeout(15_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = await assertPublicUrl(new URL(res.headers.get("location"), url));
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && init.method === "POST")) init = { ...init, method: "GET", body: undefined };
      continue;
    }
    return { res, url: url.toString() };
  }
  throw new Error("too many redirects");
}
