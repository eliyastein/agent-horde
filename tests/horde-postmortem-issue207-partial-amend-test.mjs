// Regression for #207 item 3: a partially-supports verdict that names a non-reproducing arm of a finding
// is pinned to the revision it reviewed. Amending a different sentence moved the finding to a new revision,
// and the verdict stopped appearing anywhere in the acceptance, though it refuted nothing and opened no
// challenge. The acceptance now keeps it until its reviewer re-reviews the amended revision or a
// full-scope review of that revision answers it.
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
const report = await jiti.import("../src/collaboration-report.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue207-amend-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261220-100200";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
await board.appendRunHeading(hordeDir, runId, "issue 207 partial verdict fixture");

let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
const current = (finding) => findings.listFindingsForRun(hordeDir, runId).find((f) => f.id === finding.id);
const review = (actor, finding, extra) =>
  command(actor, { action: "review", target: `F${finding.id}`, revision: findings.findingRevision(current(finding)), support: "tested", checked: "the stated scope", unchecked: "", text: "review", evidenceText: "fixture result", ...extra });
let concernN = 0;
const fileFinding = async (author, text) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true })).finding;
const amend = (finding, body) => findings.amendFinding(hordeDir, runId, finding.author, { id: finding.id, text: `${finding.title}\n${body}`, note: "reworded a different sentence" });
const carried = (frozen, finding) => frozen.issues.filter((i) => i.startsWith(`F${finding.id}:`) && i.includes("partially-supports an earlier revision"));

// A. The verdict names an arm that did not reproduce; the owner then amends a different sentence.
const fA = await fileFinding("member-1", "Status endpoint returns 200 for both arms\nthe arms are the primary path and the fallback path");
const partial = await review("member-2", fA, { verdict: "partially-supports", text: "fallback arm did not reproduce: it returns 503, not the claimed 200" });
await amend(fA, "the arms are the primary path and the fallback path, both documented");
assert.notEqual(partial.review.revision, findings.findingRevision(current(fA)), "the amend moved the finding to a new revision");

let frozen = report.freezeAcceptance(hordeDir, runId);
const issuesA = carried(frozen, fA);
assert.equal(issuesA.length, 1, `the earlier partial verdict stays on the acceptance: ${JSON.stringify(frozen.issues)}`);
assert.ok(issuesA[0].includes(partial.review.id) && issuesA[0].includes("member-2"), "the review and its reviewer are named");
assert.ok(issuesA[0].includes("fallback arm did not reproduce"), "what the review recorded as not reproducing is shown");
assert.ok(fs.readFileSync(path.join(runDir, "ACCEPTANCE.md"), "utf8").includes("fallback arm did not reproduce"), "and it reaches ACCEPTANCE.md");

// A later review that checked only the other arms does not answer it.
await review("member-3", fA, { verdict: "partially-supports", unchecked: "the fallback path", text: "primary arm reproduced" });
assert.equal(carried(report.freezeAcceptance(hordeDir, runId), fA).length, 1, "a partial review of the other arms leaves it standing");

// A full-scope review of the amended revision answers it.
await review("member-4", fA, { verdict: "supports", text: "both arms reproduced on the amended text" });
assert.equal(carried(report.freezeAcceptance(hordeDir, runId), fA).length, 0, "a full-scope review of the current revision answers it");

// B. The same reviewer re-reviewing the amended revision answers their own earlier verdict.
const fB = await fileFinding("member-1", "Cache keeps entries for an hour\nthe ttl and the eviction order");
await review("member-2", fB, { verdict: "partially-supports", text: "eviction order did not reproduce" });
await amend(fB, "the ttl and the eviction order, in the default config");
assert.equal(carried(report.freezeAcceptance(hordeDir, runId), fB).length, 1, "standing before the reviewer returns");
await review("member-2", fB, { verdict: "partially-supports", unchecked: "the non-default config", text: "eviction order now reproduces" });
assert.equal(carried(report.freezeAcceptance(hordeDir, runId), fB).length, 0, "the reviewer's own review of the amended revision answers it");

// C. Nothing is carried when the finding was never amended, or the verdict was not partial.
const fC = await fileFinding("member-1", "Log rotation runs nightly\nthe schedule and the retention");
await review("member-2", fC, { verdict: "partially-supports", text: "retention did not reproduce" });
const fD = await fileFinding("member-1", "Backups are encrypted\nthe cipher and the key storage");
await review("member-2", fD, { verdict: "supports", text: "reproduced" });
await amend(fD, "the cipher and the key storage, checked at rest");
frozen = report.freezeAcceptance(hordeDir, runId);
assert.equal(carried(frozen, fC).length, 0, "a partial verdict on the current revision is not an earlier-revision carry");
assert.equal(carried(frozen, fD).length, 0, "an earlier supporting verdict is not carried");

console.log(`PASS: issue 207 earlier partial verdict survives amendment (${cwd})`);
