// Regression for issue #164: ACCEPTANCE.md must state the review-coverage split as distinct
// numbers (full-scope / limited / unreviewed / disputed / ...), so a run where no finding reaches
// full scope cannot read as settled from a single supports tally.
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
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue164-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261206-090000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 4\nVerifier: member-4\n");
await board.appendRunHeading(hordeDir, runId, "issue 164 fixture");

let call = 0;
const command = async (actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
let concernN = 0;
const fileFinding = async (author, text) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true })).finding;
const review = (actor, finding, extra) =>
  command(actor, { action: "review", target: `F${finding.id}`, revision: findings.findingRevision(finding), support: "reproduced", checked: "the stated scope", evidenceText: "reproduced in a fixture", text: "review", ...extra });

// Three findings: one fully covered, one reviewed with a disclosed gap, one never reviewed.
const full = await fileFinding("member-1", "Fully covered claim\nmeasured");
const limited = await fileFinding("member-2", "Partially covered claim\nmeasured");
await fileFinding("member-3", "Never reviewed claim\nmeasured");

await review("member-4", full, { verdict: "supports", unchecked: "" });
await review("member-4", limited, { verdict: "supports", unchecked: "the second configuration" });

report.freezeAcceptance(hordeDir, runId);
const acceptance = fs.readFileSync(path.join(runDir, "ACCEPTANCE.md"), "utf8");
assert.match(
  acceptance,
  /Finding review coverage: 1 full-scope, 1 limited\/inconclusive, 1 unreviewed, 0 disputed, 0 legacy-only, 0 superseded \(of 3\)/,
  `coverage line missing or wrong:\n${acceptance.split("\n").slice(0, 6).join("\n")}`,
);

// The same counts are carried in ACCEPTANCE.json for the dashboard.
const json = JSON.parse(fs.readFileSync(path.join(runDir, "ACCEPTANCE.json"), "utf8"));
assert.deepEqual(json.coverage, { full: 1, limited: 1, unreviewed: 1, disputed: 0, legacy: 0, superseded: 0 });

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 164 acceptance coverage split");
