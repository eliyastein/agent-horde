// Regression for issue #144: confirm-solved must be independent of the answer's content.
// A. An answer cannot be validated while an artifact it names has no current-revision review by
//    anyone other than the artifact's owner and the answer's proposer.
// B. Once the artifact has such a review, its owner's confirmation counts only for the cited work
//    it did not write (#189), and a member who wrote none of it validates outright - the
//    review-holder and the confirmer may differ.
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
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");
const actions = await jiti.import("../src/tool/actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue144-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261205-101500";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 4\nVerifier: member-4\n");
await board.appendRunHeading(hordeDir, runId, "issue 144 fixture");

let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
const act = (actor, params) => actions.runHordeAction(hordeDir, actor, params, runId, { attempt: "a1", requestId: `act-${++call}` });
let concernN = 0;
const fileFinding = async (author, text) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true })).finding;

// member-3 owns the cited guide; member-1 authored the cited finding and proposes the answer.
fs.writeFileSync(path.join(runDir, "artifacts/guide.md"), "# guide\n\nthe campaign reports to agilekit.com\n");
const guide = (await command("member-3", { action: "artifact", artifactPath: "artifacts/guide.md", artifactKind: "document", criteria: "accurate and sourced" })).artifact;
const f1 = await fileFinding("member-1", "Heritage marker points to agilekit.com\ndecoded from the archive");
await act("member-1", { action: "solved", text: `The campaign reports to agilekit.com, per the guide ${guide.id} and F${f1.id}` });

// ---- A. nobody but the guide's owner and the proposer has reviewed it: confirmation is refused ----
await assert.rejects(
  act("member-2", { action: "confirm-solved", text: "looks right" }),
  new RegExp(`the answer names ${guide.id}, which nobody other than its owner and the proposer has reviewed at the current revision`),
);
// The proposer's own review of the guide is not independent either.
await command("member-1", {
  action: "review", target: guide.id, revision: guide.hash, verdict: "supports", support: "sourced",
  checked: "the whole claim", unchecked: "", evidenceText: "read the guide", text: "guide holds",
});
await assert.rejects(act("member-2", { action: "confirm-solved", text: "looks right" }), /which nobody other than its owner and the proposer has reviewed/);

// The helper names who wrote each cited item: member-1 the finding, member-3 the guide.
const owners = findings.answerCitationOwners(hordeDir, runId, `the guide ${guide.id} and F${f1.id}`);
assert.deepEqual(Object.fromEntries(owners), { [`F${f1.id}`]: "member-1", [guide.id]: "member-3" });

// member-4 (the verifier) reviews the guide at its current revision.
await command("member-4", {
  action: "review", target: guide.id, revision: guide.hash, verdict: "supports", support: "sourced",
  checked: "the whole claim", unchecked: "", evidenceText: "read the source and confirmed the host", text: "guide holds",
});

// ---- B. the guide owner's confirmation covers only the finding; a member who wrote nothing validates ----
const partial = await act("member-3", { action: "confirm-solved", text: "the finding checks out" });
assert.match(partial.text, new RegExp(`Recorded your confirmation for the cited work you did not write \\(F${f1.id}\\)`));
assert.match(partial.text, new RegExp(`validated once a member who did not write ${guide.id} confirms it`));
assert.equal(partial.confirmation, "partial");

// member-2 held no review itself, but member-4's independent review covers the guide, so member-2 - who
// wrote none of the cited work - validates outright.
const confirmed = await act("member-2", { action: "confirm-solved", text: "independent of the guide and the finding" });
assert.match(confirmed.text, /Validated the SOLVED proposal/, "an unconflicted member validates once the guide has an independent review");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 144 confirm-solved independence and current-revision artifact review");
