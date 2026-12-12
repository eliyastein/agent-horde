// Regression for issue #142: the verifier claim-block gate must not fight a stale review queue.
// A. The gate counts findings no one has reviewed at the current revision, so once OTHER members
//    drain the queue the verifier can claim, even if the verifier itself only reviewed superseded
//    revisions.
// B. A finding authored by the verifier cannot review itself, so freeze flags it as needing a peer
//    review rather than a silent generic "no independent review".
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
const ideas = await jiti.import("../src/ledger/ideas.ts");
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");
const actions = await jiti.import("../src/tool/actions.ts");
const report = await jiti.import("../src/collaboration-report.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue142-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261204-224623";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 4\nVerifier: member-3\n");
await board.appendRunHeading(hordeDir, runId, "issue 142 fixture");

let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
const act = (actor, params, role) => actions.runHordeAction(hordeDir, actor, params, runId, { attempt: "a1", requestId: `act-${++call}`, role });
const review = (actor, finding, extra) =>
  command(actor, { action: "review", target: `F${finding.id}`, revision: findings.findingRevision(finding), support: "sourced", checked: "the stated scope", text: "review", ...extra });
let concernN = 0;
const fileFinding = async (author, text, meta = {}) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true, ...meta })).finding;
const verifierRole = "You are the verifier. Reproduce the highest-importance unverified findings first.";

// ---- A. the gate expires when other members drain the queue ----
const f1 = await fileFinding("member-1", "Import share is 14%\nseen in the filing", { importance: "high" });
const f2 = await fileFinding("member-2", "Caption uses italics\nstyle only", { importance: "low" });
const spare = (await ideas.addIdea(hordeDir, "member-3", "enumerate the remaining tables")).idea;

// Nobody has reviewed either finding: the verifier is blocked from claiming.
await assert.rejects(
  act("member-3", { action: "claim", id: spare.id }, verifierRole),
  new RegExp(`you are the verifier and 2 finding\\(s\\) by other members await your review: F${f1.id}, F${f2.id}`),
);

// Other members - not the verifier - review both current revisions, draining the queue.
await review("member-4", f1, { verdict: "inconclusive", unchecked: "the second printing", evidenceText: "first printing checked" });
await review("member-4", f2, { verdict: "supports", unchecked: "", evidenceText: "italics confirmed" });

// The verifier has reviewed neither, but the queue is drained, so the gate no longer blocks it.
const claimed = await act("member-3", { action: "claim", id: spare.id }, verifierRole);
assert.match(claimed.text, new RegExp(`Claimed #${spare.id}`), "a queue drained by other members frees the verifier to claim");

// ---- B. freeze flags a verifier-authored finding for a peer review ----
const vf = await fileFinding("member-3", "Verifier's own figure\nfiled by the verifier", { importance: "high" });
const uf = await fileFinding("member-1", "A plain unreviewed finding\nby a worker", { importance: "medium" });
const frozen = report.freezeAcceptance(hordeDir, runId);
assert.ok(
  frozen.issues.some((i) => i.includes(`F${vf.id}`) && /verifier/.test(i) && /peer/.test(i)),
  `the verifier-authored finding is flagged for a peer review: ${JSON.stringify(frozen.issues)}`,
);
assert.ok(
  frozen.issues.includes(`F${uf.id}: no independent review of the current revision`),
  "a worker's unreviewed finding keeps the generic message",
);
assert.ok(
  !frozen.issues.some((i) => i === `F${vf.id}: no independent review of the current revision`),
  "the verifier-authored finding does not also carry the generic message",
);

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 142 verifier claim-block and peer-review flag");
