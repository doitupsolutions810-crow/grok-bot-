import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveToken } from "../../src/middleware/api-auth.js";

test("generated control API token is persisted privately and never logged", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-api-token-"));
  const file = path.join(dir, "api-token");
  const messages = [];

  try {
    const token = resolveToken({
      env: { API_AUTH: "on" },
      file,
      log: message => messages.push(message),
    });

    assert.equal(typeof token, "string");
    assert.ok(token.length >= 32);
    assert.equal(fs.readFileSync(file, "utf8").trim(), token);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /generated and stored/);
    assert.doesNotMatch(messages.join("\n"), new RegExp(token));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicitly configured API token is not regenerated or logged", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-api-token-configured-"));
  const file = path.join(dir, "api-token");
  const messages = [];
  const expected = "configured-token-value-long-enough-123456";

  try {
    const actual = resolveToken({
      env: { API_AUTH: "on", API_TOKEN: expected },
      file,
      log: message => messages.push(message),
    });

    assert.equal(actual, expected);
    assert.deepEqual(messages, []);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
