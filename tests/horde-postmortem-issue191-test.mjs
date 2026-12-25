// Regression for issue #191: a member reset because it finished with a reply or review still owed
// lost its whole context to a fresh session, once a quarter of a run's tokens, and a fresh session
// after a crash was told nothing of the work its earlier session left. A backlog reset now resumes
// the member's own session when its context is small enough, and a fresh session is told which
// findings, resources and requests it inherits.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createJiti, DEPS, PI } from "./harness.mjs";

const jiti = createJiti(import.meta.url, { fsCache: false, alias: {
  "@earendil-works/pi-coding-agent": PI,
  "@earendil-works/pi-ai": `${DEPS}/@earendil-works/pi-ai`,
  "@earendil-works/pi-tui": `${DEPS}/@earendil-works/pi-tui`,
  typebox: `${DEPS}/typebox/build/index.mjs`,
} });
const files = await jiti.import("../src/ledger/files.ts");
const board = await jiti.import("../src/ledger/board.ts");
const findings = await jiti.import("../src/ledger/findings.ts");
const resources = await jiti.import("../src/ledger/resources.ts");
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");
const supervise = await jiti.import("../src/run/supervise.ts");
const member = await jiti.import("../src/member.ts");
const prompt = await jiti.import("../src/prompt.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue191-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261225-130000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 2\n");
await board.appendRunHeading(hordeDir, runId, "issue 191 fixture");
const run = { id: runId, hordeDir, runDir, prompt: "find the defects", count: 2, resets: [] };

// ---- A. the session's context size is tracked from each model call ------------------------------
const m1 = member.newMemberState(1);
member.applyEvent(m1, { type: "message_end", message: { role: "assistant", content: [], usage: { input: 1200, output: 300, cacheRead: 40_000, cacheWrite: 800 } } });
assert.equal(m1.contextTokens, 42_000, "input, cache reads and cache writes make up the context");
member.applyEvent(m1, { type: "message_end", message: { role: "assistant", content: [], usage: { input: 900, output: 200, cacheRead: 41_500, cacheWrite: 0 } } });
assert.equal(m1.contextTokens, 42_400, "the latest call is the current size");

// ---- B. which resets resume the member's own session ---------------------------------------------
m1.endCause = "completed";
const blocking = "blocking backlog: Q7 unanswered at close";
assert.match(supervise.resumeMessage(m1, blocking), /^The parent reopened your session: it ended with blocking backlog: Q7 unanswered at close\. Answer the blocking requests it names: read 'horde inbox'/);
assert.match(supervise.resumeMessage(m1, "verification backlog: F3 unreviewed at close"), /Review the findings it names/);
assert.equal(supervise.resumeMessage(m1, "error"), undefined, "a crash gets a fresh session");
assert.equal(supervise.resumeMessage(m1, "stalled: no activity for 12m"), undefined, "a stall gets a fresh session");
assert.equal(supervise.resumeMessage({ ...m1, endCause: "killed" }, blocking), undefined, "only a session that finished is resumed");
assert.equal(supervise.resumeMessage({ ...m1, contextTokens: 100_001 }, blocking), undefined, "a large context gets a fresh session");
assert.ok(supervise.resumeMessage({ ...m1, contextTokens: 100_000 }, blocking), "up to the limit it resumes");
assert.equal(supervise.resumeMessage({ ...m1, contextTokens: undefined }, blocking), undefined, "an unknown size gets a fresh session");

// ---- C. a resumed session continues the member's session with the owed work as its message -------
const input = { run: { ...run, siblings: [] }, member: { ...m1, resume: "The parent reopened your session: owed Q7. Then stop." } };
const resumed = member.buildMemberArgs(input);
assert.ok(resumed.includes("--continue"), "pi continues the latest session in the member's session dir");
assert.equal(resumed.at(-1), "The parent reopened your session: owed Q7. Then stop.", "the owed work replaces the task prompt");
const fresh = member.buildMemberArgs({ run: { ...run, siblings: [] }, member: m1 });
assert.ok(!fresh.includes("--continue"));
assert.equal(fresh.at(-1), "find the defects");
const next = { ...m1, resume: "x" };
member.resetMemberState(next);
assert.equal(next.resume, undefined, "a later session does not continue by accident");
assert.equal(next.contextTokens, undefined);

// ---- D. a fresh session is told the work it inherits ---------------------------------------------
assert.equal(supervise.inheritedWork(run, "member-1"), "", "nothing inherited, nothing said");
const mine = (await findings.addFinding(hordeDir, runId, "member-1", "The tax is skipped for lower-case regions\nreproduced", { concern: "tax-region", concernDef: "tax region match", concernNew: true })).finding;
const replaced = (await findings.addFinding(hordeDir, runId, "member-1", "The discount boundary excludes 50\nreproduced", { concern: "discount-boundary", concernDef: "discount boundary", concernNew: true })).finding;
await findings.addFinding(hordeDir, runId, "member-2", "The discount boundary excludes exactly 50.00\nreproduced", { supersedes: replaced.id });
const lab = await resources.claimResource(hordeDir, "member-1", { name: "tax-harness", runId });
const q = (await protocol.runCollaborationAction({ hordeDir, runId, actor: "member-2", attempt: "a1", requestId: "q1" }, {
  action: "message", kind: "challenge", target: `F${mine.id}`, revision: findings.findingRevision(mine), to: "member-1", text: "which region values?",
})).text;
const qid = JSON.parse(q).message.id;
assert.equal(
  supervise.inheritedWork(run, "member-1"),
  ` The earlier session left you findings F${mine.id} (amend or supersede any that no longer hold); resources R${lab.resource.id} (check they still run before relying on them); requests ${qid} (answer them before new work).`,
);

// ---- E. the report says a resumed reset lost nothing -----------------------------------------------
const resets = [
  { member: "member-1", reason: blocking, at: Date.parse("2026-12-25T13:05:00Z"), released: [], closed: [], resumed: true, turns: 147, toolCalls: 242, tokens: 434_700 },
  { member: "member-2", reason: "error", at: Date.parse("2026-12-25T13:06:00Z"), released: [4], closed: [], turns: 51, toolCalls: 82, tokens: 142_200 },
];
const report = prompt.runReportMarkdown({
  id: runId, prompt: "find the defects", count: 2, members: [member.newMemberState(1), member.newMemberState(2)], startedAt: Date.parse("2026-12-25T13:00:00Z"),
  stopped: false, outcome: "completed", findings: [], clusters: [], claims: [], facts: [], resets,
});
assert.match(report, /member-1 \(blocking backlog: Q7 unanswered at close, resumed its session\)/);
assert.match(report, /member-1: blocking backlog: Q7 unanswered at close; resumed its session after 147 turns, 242 tool calls, [\d.]+k tok; nothing released/);
assert.match(report, /member-2: error; released #4; closed none; lost 51 turns/);

console.log("PASS: a backlog reset resumes the member's session and a fresh session is told what it inherits (#191)");
