"use strict";

function readPort(raw, fallback, name) {
  const candidate = raw === undefined || raw === null || raw === ""
    ? String(fallback)
    : String(raw);
  if (!/^[0-9]{1,5}$/.test(candidate)) {
    throw new Error(`${name} must be a decimal TCP port`);
  }
  const value = Number(candidate);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be between 1 and 65535`);
  }
  return value;
}

function loadConfig(env = process.env) {
  const port = readPort(env.PORT, 3000, "PORT");
  const cdpPort = readPort(env.CDP_PORT, 9222, "CDP_PORT");
  if (port === cdpPort) {
    throw new Error("PORT and CDP_PORT must differ");
  }

  const profile = env.BROWSER_PROFILE === undefined || env.BROWSER_PROFILE === ""
    ? "/profile"
    : String(env.BROWSER_PROFILE);
  if (!profile.startsWith("/") || profile.includes("\0")) {
    throw new Error("BROWSER_PROFILE must be an absolute container path");
  }

  const advertisedHost = env.BROWSER_CDP_ADVERTISED_HOST === undefined ||
      env.BROWSER_CDP_ADVERTISED_HOST === ""
    ? `browser:${port}`
    : String(env.BROWSER_CDP_ADVERTISED_HOST);
  const authority = /^([a-z0-9.-]+):([0-9]{1,5})$/i.exec(advertisedHost);
  const hostname = authority?.[1];
  const validHostname = typeof hostname === "string" && hostname.length <= 253 &&
    hostname.split(".").every(label =>
      label.length >= 1 && label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
    );
  if (!authority || !validHostname) {
    throw new Error("BROWSER_CDP_ADVERTISED_HOST must be a valid fixed host:port authority");
  }
  const advertisedPort = Number(authority[2]);
  if (!Number.isInteger(advertisedPort) || advertisedPort < 1 || advertisedPort > 65535) {
    throw new Error("BROWSER_CDP_ADVERTISED_HOST port must be between 1 and 65535");
  }
  if (advertisedPort !== port) {
    throw new Error("BROWSER_CDP_ADVERTISED_HOST port must match PORT");
  }

  return Object.freeze({ profile, port, cdpPort, advertisedHost });
}

module.exports = { loadConfig };
