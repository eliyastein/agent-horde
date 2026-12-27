// #147: member turn/tool metrics accumulate across every session, not just the last one, so the
// run report's totals reflect all sessions a member had rather than resetting on each reset.
import assert from "node:assert/strict";
import { createJiti } from "./harness.mjs";

const jiti = createJiti(import.meta.url, { fsCache: false });
const member = await jiti.import("../src/member.ts");
const prompt = await jiti.import("../src/prompt.ts");

const turnEvent = (cost) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "work" }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
    stopReason: "toolUse",
  },
});
const toolEvent = { type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: { command: "ls" } };

const m = member.newMemberState(1);
// Unset until the first event, so the report's `?? turns` fallback covers event-free fixtures.
assert.equal(m.lifetimeTurns ?? 0, 0);
assert.equal(m.lifetimeToolCalls ?? 0, 0);

// Session 1: 3 turns, 2 tool calls.
for (let i = 0; i < 3; i++) member.applyEvent(m, turnEvent(0.001));
for (let i = 0; i < 2; i++) member.applyEvent(m, toolEvent);
assert.equal(m.turns, 3);
assert.equal(m.toolCalls, 2);
assert.equal(m.lifetimeTurns, 3);
assert.equal(m.lifetimeToolCalls, 2);

// Reset (stall reset / continuation): the current-session counters zero, lifetime is preserved.
member.resetMemberState(m);
assert.equal(m.turns, 0, "current-session turns reset");
assert.equal(m.toolCalls, 0, "current-session tool calls reset");
assert.equal(m.lifetimeTurns, 3, "lifetime turns survive a reset");
assert.equal(m.lifetimeToolCalls, 2, "lifetime tool calls survive a reset");
assert.deepEqual(m.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, "current-session usage reset");

// Session 2: 2 more turns, 1 more tool call.
for (let i = 0; i < 2; i++) member.applyEvent(m, turnEvent(0.001));
member.applyEvent(m, toolEvent);
assert.equal(m.turns, 2, "current session counts its own turns only");
assert.equal(m.lifetimeTurns, 5, "lifetime turns span both sessions");
assert.equal(m.lifetimeToolCalls, 3, "lifetime tool calls span both sessions");

// The report total counts every session (5), not the last session (2) - the #147 bug.
const total = prompt.totalUsage([m]);
assert.equal(total.turns, 5, "totalUsage sums lifetime turns across sessions");
assert.ok(Math.abs(total.cost - 0.005) < 1e-9, "totalUsage sums cost across sessions");

// #232 item 9: REPORT.md's per-member line and SUMMARY.md's member section both count every
// session, so a member that was reset and resumed shows the same turns in both files.
Object.assign(m, { status: "done", endCause: "completed" });
const runInput = {
  id: "R1", prompt: "lifetime probe", count: 1, members: [m], startedAt: 0, stopped: false,
  outcome: "completed", findings: [], clusters: [], claims: [], facts: [],
};
const report = prompt.runReportMarkdown(runInput);
assert.match(report, /^- member-1: done \(completed\) 5 turns, 75 tok$/m, report);
const summary = prompt.summaryMarkdown(runInput);
assert.match(summary, /^5 turns, 3 tool calls, 50 in \/ 25 out, /m, summary);

// Fallback: a member literal built without the lifetime counters (as the .mjs fixtures do) still
// totals via its current-session turns rather than yielding NaN.
const legacy = { turns: 7, lifetime: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.01 } };
const legacyTotal = prompt.totalUsage([legacy]);
assert.equal(legacyTotal.turns, 7, "no lifetime field falls back to current-session turns");
assert.equal(legacyTotal.cost, 0.01);

console.log("ok horde-metrics-lifetime-test");
