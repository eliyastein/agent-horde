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
const { clusterFindings } = await jiti.import("../src/ledger/clusters.ts");
const { collaborationState, hasUncheckedScope } = await jiti.import("../src/ledger/collaboration.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
const { runReportMarkdown } = await jiti.import("../src/prompt.ts");
const { newMemberState } = await jiti.import("../src/member.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-postmortem-issue148-"));
const hordeDir = initHordeDir(cwd);
const id = "20261207-220713";
const runDir = path.join(hordeDir, "runs", id);
fs.mkdirSync(runDir, { recursive: true });
await appendRunHeading(hordeDir, id, "issue 148 fixture");

const review = (actor, finding, unchecked, verdict = "supports") => runCollaborationAction({ hordeDir, runId: id, actor }, {
  action: "review", target: `F${finding.id}`, revision: findings.findingRevision(finding),
  checked: "claim reproduced end to end", unchecked, verdict, support: "reproduced", evidenceText: "independent fixture result", text: "bounded check",
});
const add = async (n, title) => (await findings.addFinding(hordeDir, id, "member-1", title, { concern: `surface-${n}`, concernDef: `separate component ${n}`, concernNew: true })).finding;

// Coverage is graded from the unchecked field's meaning, not its length (#148). A review that
// declares full coverage - empty, "none", or prose asserting nothing in the claim is unchecked -
// grades full; only a named, concrete gap grades limited.
const fEmpty = await add(1, "Finding A conclusion at src/a.ts");
await review("member-6", fEmpty, "");
const fNone = await add(2, "Finding B conclusion at src/b.ts");
await review("member-6", fNone, "none declared");
const fProse = await add(3, "Finding C conclusion at src/c.ts");
await review("member-6", fProse, "Nothing inside the stated claim is unchecked; the ownership chain reproduced end to end.");
const fGap = await add(4, "Finding D conclusion at src/d.ts");
await review("member-6", fGap, "the 2019 filing date was not independently cross-checked");

const state = collaborationState(hordeDir, id);
const status = (f) => findings.findingReviewState(f, state.reviews, state.messages).status;
assert.equal(status(fEmpty), "full", "empty unchecked is full coverage");
assert.equal(status(fNone), "full", "'none declared' is full coverage");
assert.equal(status(fProse), "full", "prose asserting nothing is unchecked is full coverage (#148)");
assert.equal(status(fGap), "limited", "a named concrete gap is limited coverage");

// The predicate reads meaning: empty and explicit negations are full coverage; a concrete gap,
// even one that uses the word "unchecked", is a named gap.
assert.equal(hasUncheckedScope(""), false);
assert.equal(hasUncheckedScope("none"), false);
assert.equal(hasUncheckedScope("none declared"), false);
assert.equal(hasUncheckedScope("N/A"), false);
assert.equal(hasUncheckedScope("nothing unchecked"), false);
assert.equal(hasUncheckedScope("Nothing inside the stated claim is unchecked."), false);
assert.equal(hasUncheckedScope("the 2019 filing date was not independently cross-checked"), true);
assert.equal(hasUncheckedScope("live reachability remains unchecked"), true);
// #210: reviewers quote the claim sentence a gap leaves unverified, so a negation counts only as the opening clause.
assert.equal(hasUncheckedScope("Nothing in the F12 claim remains unchecked"), false);
assert.equal(hasUncheckedScope("none is left unchecked"), false);
assert.equal(hasUncheckedScope('"None of the routes enforce auth" is left unverified'), true);
assert.equal(hasUncheckedScope("the replay was not run; nothing else left"), true);
assert.equal(hasUncheckedScope("the claim that nothing is cached was left unverified"), true);

// REPORT's coverage line now counts the negation-prose reviews as full-scope, not limited.
const entries = findings.listFindingsForRun(hordeDir, id);
const members = [1, 3, 6].map((n) => Object.assign(newMemberState(n), { status: "done", endCause: "completed" }));
const input = { id, prompt: "issue 148", count: 6, startedAt: Date.now(), stopped: false, members, verifier: "member-6", outcome: "completed", findings: entries, ideas: [], clusters: clusterFindings(entries), claims: [], facts: [], scopedReviews: state.reviews, reviewMessages: state.messages };
const report = runReportMarkdown(input);
assert.match(report, /3 full-scope supported; 1 limited\/inconclusive/);

console.log(`PASS: issue 148 coverage grading (${cwd})`);
