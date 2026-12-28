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
const { collaborationState, declaresOutOfClaim } = await jiti.import("../src/ledger/collaboration.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-postmortem-issue207-scope-"));
const hordeDir = initHordeDir(cwd);
const id = "20261220-100000";
fs.mkdirSync(path.join(hordeDir, "runs", id), { recursive: true });
await appendRunHeading(hordeDir, id, "issue 207 review scope fixture");

const review = async (actor, finding, unchecked, extra = {}) => JSON.parse((await runCollaborationAction({ hordeDir, runId: id, actor }, {
  action: "review", target: `F${finding.id}`, revision: findings.findingRevision(finding),
  checked: "claim reproduced end to end", unchecked, verdict: "supports", support: "tested", evidenceText: "independent fixture result", text: "bounded check", ...extra,
})).text);
const add = async (n, title) => (await findings.addFinding(hordeDir, id, "member-1", title, { concern: `surface-${n}`, concernDef: `separate component ${n}`, concernNew: true })).finding;

// Prose in `unchecked` that calls itself out-of-claim is a limits disclosure. The tool cannot tell which
// field it belongs in, so the review receipt says so and points at `limits` (#207).
assert.equal(declaresOutOfClaim("these are outside the core claim I tested"), true);
assert.equal(declaresOutOfClaim("the offline scan was not recomputed; out-of-claim for this review"), true);
assert.equal(declaresOutOfClaim("Not part of the stated criteria: live deployment"), true);
assert.equal(declaresOutOfClaim("beyond the claim's scope, one engine only"), true);
assert.equal(declaresOutOfClaim("the 2019 filing date was not independently cross-checked"), false, "a concrete in-claim gap is not out-of-claim");
assert.equal(declaresOutOfClaim("live reachability remains unchecked"), false);
assert.equal(declaresOutOfClaim("Nothing in the claim is unchecked."), false, "an in-claim negation is not out-of-claim");
assert.equal(declaresOutOfClaim(""), false);
assert.equal(declaresOutOfClaim(undefined), false);

const fOut = await add(1, "Finding A conclusion at src/a.ts");
const out = await review("member-6", fOut, "these are outside the core claim I tested: the offline scan was not recomputed");
assert.match(out.note ?? "", /outside the claim or criteria/, "an out-of-claim unchecked text gets a receipt note");
assert.match(out.note, /limits/, "the note points at limits");
assert.equal(out.review.verdict, "supports", "the review is still recorded as written");

const fGap = await add(2, "Finding B conclusion at src/b.ts");
const gap = await review("member-6", fGap, "the 2019 filing date was not independently cross-checked");
assert.equal(gap.note, undefined, "a concrete in-claim gap gets no note");

const fNone = await add(3, "Finding C conclusion at src/c.ts");
const none = await review("member-6", fNone, "none");
assert.equal(none.note, undefined, "full coverage gets no note");

// Grading is unchanged: scope is never inferred from prose, so the out-of-claim text still grades limited
// until the reviewer moves it to limits and re-records the review.
let state = collaborationState(hordeDir, id);
const status = (f) => findings.findingReviewState(f, state.reviews, state.messages).status;
assert.equal(status(fOut), "limited", "unchecked text still grades the review as limited");
const moved = await review("member-6", fOut, "", { limits: "the offline scan was not recomputed; outside the claim" });
assert.equal(moved.note, undefined, "the corrected review carries no note");
state = collaborationState(hordeDir, id);
assert.equal(status(fOut), "full", "re-recording with the disclosure in limits grades full");

console.log(`PASS: issue 207 out-of-claim review notes (${cwd})`);

// #210: members get a test they can apply per caveat, in the system prompt and on the tool parameter.
const { memberSystemPrompt } = await jiti.import("../src/prompt.ts");
const { HordeParams } = await jiti.import("../src/tool/params.ts");
const guidance = memberSystemPrompt({ hordeDir, count: 4 }).replace(/\s+/g, " ");
assert.match(guidance, /each unchecked entry quotes or names the sentence of the claim or criterion it leaves unverified/);
assert.match(guidance, /A caveat that cannot point to such a sentence .* goes in limits/);
assert.match(guidance, /State each caveat once, in one of the two fields/);
assert.match(HordeParams.properties.unchecked.description, /quoting or naming the sentence of the claim it leaves unverified/);
