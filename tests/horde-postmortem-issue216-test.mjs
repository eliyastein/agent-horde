// Regression for issue #216: a blocking request on a finding or document that another member
// replaced kept acceptance incomplete after the replacement was reviewed, because the request was
// pinned to the old id and its requester had exited. An artifact can now be replaced with
// `supersedes`, like a finding, and at wind-down a blocking request on a replaced target resolves
// once someone other than the replacement's owner reviewed the replacement without refuting it.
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
const schedule = await jiti.import("../src/run/schedule.ts");
const { newMemberState } = await jiti.import("../src/member.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue216-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261225-120000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 3\n");
await board.appendRunHeading(hordeDir, runId, "issue 216 fixture");

let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
const publish = async (actor, name, body, extra = {}) => {
  fs.writeFileSync(path.join(runDir, "artifacts", name), body);
  return (await command(actor, { action: "artifact", artifactPath: `artifacts/${name}`, artifactKind: "document", criteria: "every row cites its finding", ...extra })).artifact;
};
const challenge = async (target, revision, to) =>
  (await command("member-2", { action: "message", target, revision, to, kind: "challenge", text: "the second row cites the wrong finding" })).message;
const review = async (actor, artifact) =>
  (await command(actor, { action: "review", target: artifact.id, revision: artifact.hash, verdict: "supports", support: "sourced", checked: "every row against its finding", unchecked: "", evidenceText: "rows checked", text: "holds" })).review;

// member-1 owns a finding and a document; member-2 raises a blocking challenge on each.
const original = (await findings.addFinding(hordeDir, runId, "member-1", "The beacon posts to port 8443\nseen in the capture", { concern: "beacon-port", concernDef: "beacon port", concernNew: true })).finding;
const matrix = await publish("member-1", "matrix.md", "| row | finding |\n| 1 | F1 |\n| 2 | F3 |\n");
const dependent = await publish("member-3", "summary.md", "summary of the matrix\n", { dependsOn: [matrix.id] });
// The scheduler assigns the document a review while members run.
const members = [1, 2, 3].map((n) => newMemberState(n));
for (const m of members) m.status = "running";
const launch = { run: { id: runId, hordeDir, runDir, members, count: 3, controller: new AbortController() }, state: { disposed: false } };
await schedule.scheduleCollaboration(launch, { settleMs: 0, liveOnly: true });
const assigned = collab.openMessages(collab.collaborationState(hordeDir, runId)).find((m) => m.sender === "parent" && m.target === matrix.id);
assert.equal(assigned?.kind, "review-request");
const onFinding = await challenge(`F${original.id}`, findings.findingRevision(original), "member-1");
const onMatrix = await challenge(matrix.id, matrix.hash, "member-1");

// member-1 exits; member-3 files the corrections as replacements.
const corrected = (await findings.addFinding(hordeDir, runId, "member-3", "The beacon posts to port 8443 over TLS\nseen in the capture", { supersedes: original.id })).finding;
const n = Number(matrix.id.slice(1));
await assert.rejects(publish("member-3", "other.md", "x\n", { supersedes: 99999 }), /supersedes names A99999, which is not an artifact in this run/);
fs.writeFileSync(path.join(runDir, "artifacts", "tool.sh"), "echo hi\n");
await assert.rejects(command("member-3", { action: "artifact", artifactPath: "artifacts/tool.sh", artifactKind: "runnable", criteria: "runs", supersedes: n }), new RegExp(`${matrix.id} is a document artifact; its replacement must be the same kind`));
await assert.rejects(publish("member-3", "matrix-copy.md", "| row | finding |\n| 1 | F1 |\n| 2 | F3 |\n", { supersedes: n }), /byte-identical to A\d+; a replacement must change the file/);
const replacement = await publish("member-3", "matrix-corrected.md", "| row | finding |\n| 1 | F1 |\n| 2 | F2 |\n", { supersedes: n });
assert.equal(replacement.supersedes, matrix.id, "the replacement records what it replaces");
await assert.rejects(publish("member-2", "matrix-again.md", "y\n", { supersedes: n }), new RegExp(`${matrix.id} was already superseded by ${replacement.id}; supersede ${replacement.id} instead`));
await assert.rejects(publish("member-3", "matrix-corrected.md", "| row | finding |\n| 2 | F2 |\n", { target: replacement.id, revision: replacement.hash, supersedes: n }), /supersedes is set when the replacement is first published/);
await assert.rejects(publish("member-1", "matrix.md", "| row | finding |\n| 2 | F2 |\n", { target: matrix.id, revision: matrix.hash }), new RegExp(`${matrix.id} was superseded by ${replacement.id}; publish a revision of ${replacement.id} instead`));
await assert.rejects(command("member-2", { action: "message", target: matrix.id, to: "member-1", kind: "question", text: "still?" }), new RegExp(`${matrix.id} was superseded by ${replacement.id}`));
// A republish of the replacement keeps the link.
const republished = await publish("member-3", "matrix-corrected.md", "| row | finding |\n| 1 | F1 |\n| 2 | F2 |\n| 3 | F4 |\n", { target: replacement.id, revision: replacement.hash });
assert.equal(republished.supersedes, matrix.id);

// The scheduler skips the replaced document instead of assigning it a review the tool would refuse
// (this aborted a live run), closes its earlier assignment, and assigns the replacement.
await schedule.scheduleCollaboration(launch, { settleMs: 0, liveOnly: false });
const scheduled = collab.collaborationState(hordeDir, runId);
assert.equal(scheduled.messages.find((m) => m.id === assigned.id).state, "resolved", "the replaced document's review assignment is closed");
assert.ok(!collab.openMessages(scheduled).some((m) => m.sender === "parent" && m.target === matrix.id), "no new request targets the replaced document");
assert.ok(collab.openMessages(scheduled).some((m) => m.sender === "parent" && m.target === republished.id && m.kind === "review-request"), "the replacement is assigned a review");

// A document replaced before it was ever assigned a review is skipped too, not assigned and refused.
const draft = await publish("member-1", "notes.md", "draft notes\n");
const notes = await publish("member-3", "notes-corrected.md", "corrected notes\n", { supersedes: Number(draft.id.slice(1)) });
await schedule.scheduleCollaboration(launch, { settleMs: 0, liveOnly: false });
const afterDraft = collab.collaborationState(hordeDir, runId);
assert.ok(!afterDraft.messages.some((m) => m.target === draft.id), "the replaced draft gets no request");
assert.ok(afterDraft.messages.some((m) => m.target === notes.id && m.kind === "review-request"));

// An answer citing the replaced document is stale, and the replaced document is not a citation to confirm.
const answer = `Rows are in ${matrix.id} and F${corrected.id}`;
const all = findings.listFindingsForRun(hordeDir, runId);
assert.deepEqual(findings.staleAnswerCitations(all, answer, {}, scheduled.artifacts), [`superseded ${matrix.id} (now ${replacement.id})`]);
assert.ok(!(matrix.id in findings.answerCitations(all, answer, scheduled.artifacts)));
assert.ok(!findings.answerCitationOwners(hordeDir, runId, answer).has(matrix.id));

// Before anyone reviews the replacements, the requests stay acceptance issues, marked as fixed.
const before = report.loadCollaborationReport(hordeDir, runId, true);
assert.ok(before.issues.some((i) => i.includes(`${matrix.id} was superseded by ${replacement.id}`) && i.includes("no independent review (fixed, awaiting reattestation)")), before.issues.join("\n"));
assert.ok(before.notes.some((n) => n.startsWith(`${matrix.id}@`) && n.includes(`superseded by ${replacement.id}`)), "the replaced document is a note, not an issue");
assert.ok(!before.issues.some((i) => i.startsWith(`${matrix.id}@`)), "the replaced document itself is not an acceptance issue");
assert.ok(before.issues.some((i) => i.startsWith(`${dependent.id}@`) && i.includes(`dependency ${matrix.id} superseded by ${replacement.id}`)), "a dependent is told to republish against the replacement");
assert.equal(await report.clearOrphanedBlockers(hordeDir, runId), 0, "nothing resolves before the replacements are reviewed");

// Only a full supporting review by someone with no stake in the chain settles it: not the
// replacement's owner, not the original owner, and not a review that leaves scope unchecked.
await assert.rejects(review("member-3", republished), /an independent review needs another member/);
await review("member-1", republished);
await command("member-2", { action: "review", target: republished.id, revision: republished.hash, verdict: "supports", support: "sourced", checked: "rows 1 and 2", unchecked: "row 3", evidenceText: "two rows checked", text: "holds so far" });
assert.equal(await report.clearOrphanedBlockers(hordeDir, runId), 0, "the original owner's review and a partial review settle nothing");
await review("member-2", republished);
await command("member-2", { action: "review", target: `F${corrected.id}`, revision: findings.findingRevision(corrected), verdict: "supports", support: "tested", checked: "the port and TLS", unchecked: "", evidenceText: "re-captured", text: "holds" });

assert.equal(await report.clearOrphanedBlockers(hordeDir, runId), 2);
const state = collab.collaborationState(hordeDir, runId);
const resolution = (id) => state.messages.find((m) => m.id === id);
assert.equal(resolution(onFinding.id).state, "resolved");
assert.match(resolution(onFinding.id).resolution, new RegExp(`auto-resolved at wind-down: F${original.id} was superseded by F${corrected.id} \\(@[0-9a-f]{12}\\) after the challenge was raised and V\\d+ reviewed that revision`));
assert.equal(resolution(onMatrix.id).state, "resolved");
assert.match(resolution(onMatrix.id).resolution, new RegExp(`${matrix.id} was superseded by ${replacement.id}`));

const frozen = report.freezeAcceptance(hordeDir, runId);
assert.ok(!frozen.issues.some((i) => i.includes(onMatrix.id) || i.includes(onFinding.id)), frozen.issues.join("\n"));
const after = report.loadCollaborationReport(hordeDir, runId, true);
assert.ok(after.acceptedDocuments.includes(replacement.id), "the reviewed replacement is accepted");
assert.ok(!after.acceptedDocuments.includes(matrix.id), "the replaced document is not");

console.log("PASS: a blocking request on a replaced finding or document resolves on the reviewed replacement (#216)");
