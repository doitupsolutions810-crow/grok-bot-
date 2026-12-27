import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

process.env.AVRONE_SSE_HEARTBEAT_MS = "250";
const { sseStart, sseNote, sseDone } = await import("../src/observability/sse.js");

class FakeResponse extends EventEmitter {
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  headers = null;
  writes = [];
  writeHeadCount = 0;
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    this.writeHeadCount += 1;
  }
  write(chunk) { this.writes.push(String(chunk)); return true; }
  end() { this.writableEnded = true; this.emit("close"); }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test("SSE sends an immediate comment and periodic keepalives, without duplicate timers", async () => {
  const response = new FakeResponse();
  sseStart(response);
  sseStart(response);
  assert.equal(response.writeHeadCount, 1);
  assert.equal(response.status, 200);
  assert.ok(response.headers["content-type"].startsWith("text/event-stream"));
  assert.ok(response.writes.some(chunk => chunk.startsWith(": connected")));
  sseNote(response, { note: "plan started" });
  await delay(600);
  assert.ok(response.writes.filter(chunk => chunk.startsWith(": heartbeat")).length >= 2);
  assert.ok(response.writes.some(chunk => chunk.startsWith("data: ")), "application events remain normal SSE data");
  sseDone(response);
});

test("SSE completion stops heartbeats and emits the terminal marker", async () => {
  const response = new FakeResponse();
  sseStart(response);
  await delay(300);
  sseDone(response);
  const countAtEnd = response.writes.length;
  assert.equal(response.writableEnded, true);
  assert.ok(response.writes.at(-1).includes("[DONE]"));
  await delay(550);
  assert.equal(response.writes.length, countAtEnd, "no heartbeat should survive completion");
});

test("SSE client disconnect stops the heartbeat timer", async () => {
  const response = new FakeResponse();
  sseStart(response);
  response.destroyed = true;
  response.emit("close");
  const countAtClose = response.writes.length;
  await delay(550);
  assert.equal(response.writes.length, countAtClose);
});
