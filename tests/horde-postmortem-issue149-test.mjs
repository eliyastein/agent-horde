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

// member-1 files three findings; member-2 raises a blocking challenge on each at the current revision.
const addressed = await fileFinding("member-1", "Addressed claim\nmeasured");
const unreviewed = await fileFinding("member-1", "Revised but unreviewed claim\nmeasured");
const abandoned = await fileFinding("member-1", "Abandoned claim\nmeasured");
const challenge = async (finding) =>
  (await command("member-2", { action: "message", target: `F${finding.id}`, revision: findings.findingRevision(finding), to: "member-1", kind: "challenge", text: "please correct the figure" })).message;
const qA = await challenge(addressed);
const qU = await challenge(unreviewed);
const qB = await challenge(abandoned);

// member-1 amends the first two findings (the requested change is made), but not the third. Only
// the first amended revision gets an independent review.
const amendedA = (await findings.amendFinding(hordeDir, runId, "member-1", { id: addressed.id, text: "Addressed claim\nmeasured, figure corrected", note: "figure corrected" })).finding;
const amendedU = (await findings.amendFinding(hordeDir, runId, "member-1", { id: unreviewed.id, text: "Revised but unreviewed claim\nmeasured, figure corrected", note: "figure corrected" })).finding;
const review = (await command("member-3", { action: "review", target: `F${amendedA.id}`, revision: findings.findingRevision(amendedA), verdict: "supports", support: "tested", checked: "the corrected figure", unchecked: "", evidenceText: "re-measured", text: "holds" })).review;

// All three challenges are open blockers before wind-down.
assert.equal(collab.blockingMessages(collab.collaborationState(hordeDir, runId)).length, 3, "all challenges block before wind-down");

const cleared = await report.clearOrphanedBlockers(hordeDir, runId);
assert.equal(cleared, 1, "only the challenge whose revised target was reviewed is auto-resolved");

const state = collab.collaborationState(hordeDir, runId);
const mA = state.messages.find((m) => m.id === qA.id);
const mU = state.messages.find((m) => m.id === qU.id);
const mB = state.messages.find((m) => m.id === qB.id);
assert.equal(mA.state, "resolved", "the addressed and reviewed challenge is resolved");
assert.match(mA.resolution, new RegExp(`auto-resolved at wind-down: F\\d+ was revised .* and ${review.id} reviewed that revision, so the requested change is taken as made`), `addressed: ${mA.resolution}`);
// #190: a revision bump alone is not a resolution; the unreviewed revision keeps the challenge open.
assert.notEqual(mU.state, "resolved", "a revised target with no review of the new revision keeps its challenge open");
assert.notEqual(mB.state, "resolved", "the challenge on an unchanged target stays open");
assert.deepEqual(collab.blockingMessages(state).map((m) => m.id).sort(), [qU.id, qB.id].sort(), "the unreviewed-revision and unchanged-target challenges still block");

// Freeze drops the auto-resolved challenge, names the unreviewed revision as awaiting
// reattestation, and lists the unchanged-target one without that note.
const frozen = report.freezeAcceptance(hordeDir, runId);
assert.equal(frozen.status, "incomplete");
const acceptance = fs.readFileSync(path.join(runDir, "ACCEPTANCE.md"), "utf8");
assert.doesNotMatch(acceptance, new RegExp(`${qA.id}\\b.*blocking`), "the auto-resolved challenge is not an acceptance blocker");
const revisionU = findings.findingRevision(amendedU).slice(0, 12);
assert.match(
  acceptance,
  new RegExp(`${qU.id} F${amendedU.id}: \\w+ blocking challenge[^;]*; F${amendedU.id} was revised to @${revisionU} after it was raised and that revision has no independent review \\(fixed, awaiting reattestation\\)`),
  "the revised-but-unreviewed challenge holds acceptance and says why",
);
const lineB = acceptance.split("\n").find((line) => line.startsWith(`- ${qB.id} `));
assert.ok(lineB && /blocking challenge/.test(lineB), "the unaddressed challenge still holds acceptance");
assert.doesNotMatch(lineB, /awaiting reattestation/, "an unchanged target is not described as fixed");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 149 wind-down clears orphaned blocking challenges");
