import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "../src/agents/runtime.js";

const agent = { id: "recovery-test", systemPrompt: "Use the available tool then summarize.", tools: ["terminal"], mode: "chat" };
const tools = [{
  name: "terminal",
  description: "Run one deterministic test command",
  parameters: { type: "object", properties: {} },
  run: async () => ({ stdout: "Darwin" })
}];

test("one empty assistant turn after a tool result gets one bounded recovery turn", async () => {
  let calls = 0;
  const messageSnapshots = [];
  const answer = await runAgent(agent, "Run terminal and summarize.", tools, {
    maxSteps: 5,
    chatRoute: async messages => {
      calls++;
      messageSnapshots.push(messages.map(message => ({ role: message.role, content: message.content })));
      if (calls === 1) {
        return { tool_calls: [{ id: "call-1", function: { name: "terminal", arguments: "{}" } }] };
      }
      if (calls === 2) return { content: "" };
      return { content: "Darwin" };
    }
  });
  assert.equal(answer, "Darwin");
  assert.equal(calls, 3);
  assert.ok(messageSnapshots[2].some(message => message.role === "tool" && message.content.includes("Darwin")));
  assert.ok(messageSnapshots[2].some(message => message.role === "user" && message.content.includes("last assistant response was empty")));
});

test("a second empty response fails clearly without another retry loop", async () => {
  let calls = 0;
  const answer = await runAgent(agent, "Run terminal and summarize.", tools, {
    maxSteps: 8,
    chatRoute: async () => {
      calls++;
      if (calls === 1) {
        return { tool_calls: [{ id: "call-1", function: { name: "terminal", arguments: "{}" } }] };
      }
      return { content: "" };
    }
  });
  assert.equal(calls, 3);
  assert.equal(answer, "The model returned an empty response after the available tool steps.");
});
