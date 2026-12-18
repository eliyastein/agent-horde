// #95 defect 2: the verifier cannot review what it authored, so its own load-bearing findings get
// a designated backup reviewer. authorBacklog re-spawns that backup (symmetric to verificationBacklog)
// when the verifier's critical/high findings are still unreviewed at the backup's close.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti, DEPS, PI } from "./harness.mjs";

const jiti = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": PI,
    "@earendil-works/pi-ai": `${DEPS}/@earendil-works/pi-ai`,
    "@earendil-works/pi-tui": `${DEPS}/@earendil-works/pi-tui`,
    typebox: `${DEPS}/typebox/build/index.mjs`,
  },
});
const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
const { appendRunHeading } = await jiti.import("../src/ledger/board.ts");
const { addFinding, findingRevision } = await jiti.import("../src/ledger/findings.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
const { newMemberState } = await jiti.import("../src/member.ts");
const { backupReviewer, authorBacklog, verificationBacklog } = await jiti.import("../src/run/supervise.ts");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-verifier-backlog-"));
const hordeDir = initHordeDir(cwd);
const runId = "R1";
await appendRunHeading(hordeDir, runId, "verifier backlog fixture");
const run = { hordeDir, id: runId, verifier: "member-3", count: 3 };
const done = (n) => Object.assign(newMemberState(n), { endCause: "completed" });

// The verifier (member-3) authors a critical finding; nobody has reviewed it.
const vf = (await addFinding(hordeDir, runId, "member-3", "load-bearing claim at src/core.ts", { importance: "critical", concern: "core", concernDef: "core component", concernNew: true })).finding;
// member-1 authors a low-importance finding of its own (should never pull member-1 back for its own work).
await addFinding(hordeDir, runId, "member-1", "a minor note", { importance: "low", concern: "minor", concernDef: "minor thing", concernNew: true });

// The backup reviewer is the first non-verifier member.
assert.equal(backupReviewer(run), "member-1");
assert.equal(backupReviewer({ ...run, verifier: undefined }), undefined, "no verifier, no backup");

// The backup reviewer owes the verifier's critical finding at close; other members do not.
assert.match(authorBacklog(run, done(1)), new RegExp(`verification backlog: F${vf.id} unreviewed at close`), "backup reviewer owes the verifier's finding");
assert.equal(authorBacklog(run, done(2)), undefined, "a non-backup member is not pulled back for the verifier's finding");
// The verifier itself is never routed its own finding (self-review does not count anyway).
assert.equal(authorBacklog(run, done(3)), undefined, "the verifier is not its own backup");
// verificationBacklog (verifier -> others) does not fire: the only critical finding is the verifier's own.
assert.equal(verificationBacklog(run, done(3)), undefined, "the verifier owes no review of its own finding");

// Once member-1 independently reviews it, the backlog clears.
await runCollaborationAction({ hordeDir, runId, actor: "member-1" }, {
  action: "review", target: `F${vf.id}`, revision: findingRevision(vf),
  verdict: "supports", support: "tested", checked: "reproduced the mechanism", unchecked: "",
  evidenceText: "independent reproduction result", text: "independent check",
});
assert.equal(authorBacklog(run, done(1)), undefined, "the backlog clears after an independent review");

// A member that only exited incomplete is not held on this backlog (reset covers that path).
assert.equal(authorBacklog(run, Object.assign(newMemberState(1), { endCause: "killed" })), undefined, "only a completed close is checked");

console.log("PASS: horde-verifier-backlog-test");
