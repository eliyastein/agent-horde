// #150 item 9: a blocking message that no recipient ever received cannot be an objection anyone
// could answer. At freeze it is recorded as an infra note instead of being held against acceptance,
// so a blocker raised in the last seconds before stop-clean does not turn a solved run incomplete.
// While the run is live the same blocker still counts, since it may yet be delivered.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createJiti, DEPS, PI } from "./harness.mjs";

const jiti = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": PI,
    "@earendil-works/pi-ai": `${DEPS}/@earendil-works/pi-ai`,
    "@earendil-works/pi-tui": `${DEPS}/@earendil-works/pi-tui`,
    typebox: `${DEPS}/typebox/build/index.mjs`,
  },
});
const files = await jiti.import("../src/ledger/files.ts");
const board = await jiti.import("../src/ledger/board.ts");
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");
const report = await jiti.import("../src/collaboration-report.ts");
const events = await jiti.import("../src/ledger/events.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-undelivered-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261210-120000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 3\nVerifier: member-3\n");
await board.appendRunHeading(hordeDir, runId, "undelivered blocker probe");
let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);

// member-1 publishes two artifacts. One blocker is raised BEFORE the solve is proposed (a dispute
// from active work), the other AFTER (wind-down-race noise). Neither is ever delivered.
fs.writeFileSync(path.join(runDir, "artifacts/early.cjs"), "console.log('ok');\n");
fs.writeFileSync(path.join(runDir, "artifacts/late.cjs"), "console.log('ok');\n");
const early = (await command("member-1", { action: "artifact", artifactPath: "artifacts/early.cjs", criteria: "prints ok" })).artifact;
const late = (await command("member-1", { action: "artifact", artifactPath: "artifacts/late.cjs", criteria: "prints ok" })).artifact;

// A blocker raised during active work, before any solve.
const earlyBlock = (await command("member-2", { action: "message", target: early.id, to: "member-1", kind: "blocker", text: "dispute during active work" })).message;
// The solve is proposed, then a blocker is raised after it and never delivered.
await events.recordEvent({ hordeDir, runId, actor: "parent", attempt: "lifecycle" }, "solved-proposed", { payload: { member: "member-1" } });
const lateBlock = (await command("member-2", { action: "message", target: late.id, to: "member-1", kind: "blocker", text: "late objection raised just before stop" })).message;

const live = report.loadCollaborationReport(hordeDir, runId);
assert.ok(live.issues.some((i) => i.includes(lateBlock.id)), "while live, even a late undelivered blocker still counts");
assert.equal(live.notes.length, 0, "no infra notes before the run ends");

// At freeze the late, never-delivered blocker is an infra note; the earlier one still counts.
const frozen = report.freezeAcceptance(hordeDir, runId);
assert.ok(!frozen.issues.some((i) => i.includes(lateBlock.id)), `the late undelivered blocker must not be an acceptance issue: ${JSON.stringify(frozen.issues)}`);
assert.ok(frozen.issues.some((i) => i.includes(earlyBlock.id)), "a blocker raised before the solve still counts even if undelivered");
const accepted = JSON.parse(fs.readFileSync(path.join(runDir, "ACCEPTANCE.json"), "utf8"));
assert.ok(accepted.notes.some((n) => n.startsWith("infra:") && n.includes(lateBlock.id)), `the late blocker must be an infra note: ${JSON.stringify(accepted.notes)}`);
assert.ok(!accepted.notes.some((n) => n.includes(earlyBlock.id)), "the earlier blocker is not excused");
assert.match(fs.readFileSync(path.join(runDir, "ACCEPTANCE.md"), "utf8"), /## Infra notes/, "ACCEPTANCE.md surfaces the infra note");

// Fail-open guard: if the standing proposal was withdrawn and work continued, a blocker raised
// after it is NOT excused, even though it is undelivered. Only a proposal still standing at freeze
// excuses its late blockers.
{
  const runId2 = "20261210-130000";
  const runDir2 = path.join(hordeDir, "runs", runId2);
  fs.mkdirSync(path.join(runDir2, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(runDir2, "TASK.md"), "Members: 3\nVerifier: member-3\n");
  await board.appendRunHeading(hordeDir, runId2, "withdrawn proposal probe");
  const command2 = async (actor, params) =>
    JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId: runId2, actor, attempt: "a1", requestId: `w-${++call}` }, params)).text);
  fs.writeFileSync(path.join(runDir2, "artifacts/w.cjs"), "console.log('ok');\n");
  const art = (await command2("member-1", { action: "artifact", artifactPath: "artifacts/w.cjs", criteria: "prints ok" })).artifact;
  await events.recordEvent({ hordeDir, runId: runId2, actor: "parent", attempt: "lifecycle" }, "solved-proposed", { payload: {} });
  const afterProposal = (await command2("member-2", { action: "message", target: art.id, to: "member-1", kind: "blocker", text: "dispute during continued work" })).message;
  // The proposal is withdrawn; no proposal stands at freeze.
  await events.recordEvent({ hordeDir, runId: runId2, actor: "parent", attempt: "lifecycle" }, "solved-withdrawn", { payload: {} });
  const frozen2 = report.freezeAcceptance(hordeDir, runId2);
  assert.ok(
    frozen2.issues.some((i) => i.includes(afterProposal.id)),
    `with no standing proposal, an undelivered blocker still counts: ${JSON.stringify(frozen2.issues)}`,
  );
  const accepted2 = JSON.parse(fs.readFileSync(path.join(runDir2, "ACCEPTANCE.json"), "utf8"));
  assert.equal(accepted2.notes.length, 0, "a withdrawn proposal excuses nothing");
}

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: horde-undelivered-blocker-test");
