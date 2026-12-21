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
const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
const { appendRunHeading } = await jiti.import("../src/ledger/board.ts");
const findings = await jiti.import("../src/ledger/findings.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-postmortem-issue207-gate-"));
const hordeDir = initHordeDir(cwd);
const id = "20261220-100100";
fs.mkdirSync(path.join(hordeDir, "runs", id), { recursive: true });
await appendRunHeading(hordeDir, id, "issue 207 gate message fixture");

const review = (actor, finding, unchecked, verdict = "supports") => runCollaborationAction({ hordeDir, runId: id, actor }, {
  action: "review", target: `F${finding.id}`, revision: findings.findingRevision(finding),
  checked: "claim checked", unchecked, verdict, support: "tested", evidenceText: "independent fixture result", text: "bounded check",
});
const add = async (n, title) => (await findings.addFinding(hordeDir, id, "member-1", title, { concern: `surface-${n}`, concernDef: `separate component ${n}`, concernNew: true })).finding;
const message = (ids) => {
  const pending = findings.unverifiedFindings(hordeDir, id);
  return findings.verificationDebtMessage(hordeDir, id, pending.filter((f) => ids.includes(f.id)));
};

// One finding per review state that unverifiedFindings lumps together (#207).
const fNone = await add(1, "Finding A conclusion at src/a.ts");
const fGap = await add(2, "Finding B conclusion at src/b.ts");
const fRef = await add(3, "Finding C conclusion at src/c.ts");
await review("member-6", fGap, "the offline scan was not recomputed");
await review("member-6", fRef, "", "refutes");

const pending = findings.unverifiedFindings(hordeDir, id).map((f) => f.id).sort();
assert.deepEqual(pending, [fNone.id, fGap.id, fRef.id].sort(), "all three states are still pending verification");

// Mixed: each state is named, the reviewed ones are not called unreviewed, and the override names what it waives.
const mixed = message([fNone.id, fGap.id, fRef.id]);
assert.match(mixed, new RegExp(`1 finding\\(s\\) have no independent review: F${fNone.id}\\.`), "only the unreviewed finding is called unreviewed");
assert.match(mixed, new RegExp(`have a review with open in-claim gaps: F${fGap.id} \\(V\\d+ by member-6 left unchecked: the offline scan was not recomputed\\)`), "the in-claim gap is named");
assert.match(mixed, new RegExp(`are refuted by a review: F${fRef.id} \\(V\\d+ by member-6\\)`), "the refuting review is named");
assert.match(mixed, /PI_HORDE_ALLOW_UNVERIFIED=1/, "the override is offered while something is unreviewed");
assert.match(mixed, /waives every finding listed here, reviewed ones too/, "the override says it also waives the reviewed ones");
assert.ok(!new RegExp(`no independent review:[^.]*F${fGap.id}`).test(mixed), "a reviewed finding is never called unreviewed");
assert.ok(!new RegExp(`no independent review:[^.]*F${fRef.id}`).test(mixed));

// Only reviewed findings (limited or refuted): the message is true and carries no override hint.
const reviewedOnly = message([fGap.id, fRef.id]);
assert.ok(!/PI_HORDE_ALLOW_UNVERIFIED/.test(reviewedOnly), "the override hint belongs only to the unreviewed state");
assert.ok(!/no independent review/.test(reviewedOnly), "no false 'no independent review' claim for reviewed findings");
assert.match(reviewedOnly, /open in-claim gaps/);
assert.match(reviewedOnly, /refuted by a review/);

// Only unreviewed: the original hint, with no waiver aside.
const unreviewedOnly = message([fNone.id]);
assert.match(unreviewedOnly, /PI_HORDE_ALLOW_UNVERIFIED=1/);
assert.ok(!/waives every finding/.test(unreviewedOnly));

console.log(`PASS: issue 207 wind-down gate message (${cwd})`);
