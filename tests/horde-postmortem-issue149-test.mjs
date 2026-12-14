// Regression for issue #149: at wind-down a blocking challenge whose target was revised after the
// challenge was raised is auto-resolved (the owner already published the requested change), so it no
// longer holds acceptance on a fix that was made. A challenge whose target is unchanged stays open.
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
const collab = await jiti.import("../src/ledger/collaboration.ts");
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");
const report = await jiti.import("../src/collaboration-report.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue149-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261207-150000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 3\nVerifier: member-3\n");
await board.appendRunHeading(hordeDir, runId, "issue 149 fixture");

let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
let concernN = 0;
const fileFinding = async (author, text) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true })).finding;

// member-1 files two findings; member-2 raises a blocking challenge on each at the current revision.
const addressed = await fileFinding("member-1", "Addressed claim\nmeasured");
const abandoned = await fileFinding("member-1", "Abandoned claim\nmeasured");
const qA = (await command("member-2", { action: "message", target: `F${addressed.id}`, revision: findings.findingRevision(addressed), to: "member-1", kind: "challenge", text: "please correct the figure" })).message;
const qB = (await command("member-2", { action: "message", target: `F${abandoned.id}`, revision: findings.findingRevision(abandoned), to: "member-1", kind: "challenge", text: "please correct the figure" })).message;

// member-1 amends the first finding (the requested change is made), but not the second.
await findings.amendFinding(hordeDir, runId, "member-1", { id: addressed.id, text: "Addressed claim\nmeasured, figure corrected", note: "figure corrected" });

// Both challenges are open blockers before wind-down.
assert.equal(collab.blockingMessages(collab.collaborationState(hordeDir, runId)).length, 2, "both challenges block before wind-down");

const cleared = await report.clearOrphanedBlockers(hordeDir, runId);
assert.equal(cleared, 1, "only the challenge whose target was revised is auto-resolved");

const state = collab.collaborationState(hordeDir, runId);
const mA = state.messages.find((m) => m.id === qA.id);
const mB = state.messages.find((m) => m.id === qB.id);
assert.equal(mA.state, "resolved", "the addressed challenge is resolved");
assert.match(mA.resolution, /auto-resolved at wind-down: F\d+ was revised .* so the requested change is taken as made/, `addressed: ${mA.resolution}`);
assert.notEqual(mB.state, "resolved", "the challenge on an unchanged target stays open");
assert.deepEqual(collab.blockingMessages(state).map((m) => m.id), [qB.id], "only the unchanged-target challenge still blocks");

// Freeze no longer lists the auto-resolved challenge, but still lists the unchanged-target one.
report.freezeAcceptance(hordeDir, runId);
const acceptance = fs.readFileSync(path.join(runDir, "ACCEPTANCE.md"), "utf8");
assert.doesNotMatch(acceptance, new RegExp(`${qA.id}\\b.*blocking`), "the auto-resolved challenge is not an acceptance blocker");
assert.match(acceptance, new RegExp(`${qB.id}\\b.*blocking`), "the unaddressed challenge still holds acceptance");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 149 wind-down clears orphaned blocking challenges");
