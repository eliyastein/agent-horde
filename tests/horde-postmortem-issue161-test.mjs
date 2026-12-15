// Regression for issue #161: a resource note that cites a path which does not exist under the run
// tree is held against acceptance at freeze (not merely annotated), so a stale registry entry must
// be amended rather than silently inherited by the deliverable. A note whose path exists is not
// flagged.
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
const actions = await jiti.import("../src/tool/actions.ts");
const report = await jiti.import("../src/collaboration-report.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue161-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261207-120000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 2\nVerifier: member-2\n");
await board.appendRunHeading(hordeDir, runId, "issue 161 fixture");

// A real artifact backs R1's note; R2's note points at a file that was never created.
fs.writeFileSync(path.join(runDir, "artifacts/real.json"), "{}\n");
// R3's note cites an existing artifact directory by its horde-dir-relative path, the way
// members commonly do (`.horde/runs/<id>/artifacts/<dir>`); it must resolve, not double-root.
fs.mkdirSync(path.join(runDir, "artifacts/lab-dir"), { recursive: true });
const act = (member, params) => actions.runHordeAction(hordeDir, member, params, runId, { attempt: "a1", requestId: `r-${Math.random()}` });
await act("member-1", { action: "resource", name: "real lab", note: "http server, results at artifacts/real.json" });
await act("member-2", { action: "resource", name: "ghost lab", note: "http server, results at artifacts/ghost.json" });
await act("member-1", { action: "resource", name: "rooted lab", note: `fixtures under .horde/runs/${runId}/artifacts/lab-dir` });

// R4 was claimed in an earlier run and its prior-run path is gone. This run cannot amend it (#172).
const priorRun = "20261206-120000";
fs.mkdirSync(path.join(hordeDir, "runs", priorRun), { recursive: true });
await actions.runHordeAction(hordeDir, "member-1", { action: "resource", name: "carried lab", note: `results at .horde/runs/${priorRun}/artifacts/gone.json` }, priorRun, { attempt: "a0", requestId: "r-prior" });

report.freezeAcceptance(hordeDir, runId);
const acceptance = fs.readFileSync(path.join(runDir, "ACCEPTANCE.md"), "utf8");

assert.match(
  acceptance,
  /R2: resource note cites a path that does not exist: artifacts\/ghost\.json; amend the note or drop the citation/,
  `the stale registry path is an acceptance issue:\n${acceptance}`,
);
assert.doesNotMatch(acceptance, /R1: resource note cites a path that does not exist/, "a note whose path exists is not flagged");
assert.doesNotMatch(
  acceptance,
  /R3: resource note cites a path that does not exist/,
  `a horde-dir-relative path to an existing directory must resolve:\n${acceptance}`,
);
assert.doesNotMatch(acceptance, /R4: resource note cites/, `a resource owned by an earlier run is not this run's debt:\n${acceptance}`);
assert.match(acceptance, /^Status: incomplete$/m, "an unresolved registry path holds acceptance incomplete");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 161 stale resource-registry path blocks freeze");
