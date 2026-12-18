// #125: a deliverable must not report a runnable step as un-executed from the absence of a record.
// A negative execution claim needs a recorded attempt (command + exit status) or a "not attempted"
// label in its paragraph; an unsupported negative is flagged rather than passed as a defect.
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
const citations = await jiti.import("../src/citations.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-execution-claim-"));
const runDir = path.join(cwd, "run");
fs.mkdirSync(runDir, { recursive: true });

const flagged = (text) =>
  citations.generatedArtifactWarnings({ cwd, runDir }, "DELIVERABLE.md", text, []).filter((w) => w.includes("not executed"));

// ---- an unsupported negative execution claim is flagged ----------------------------------------
assert.equal(flagged("The seed script has never been executed, so the result is unproven.").length, 1,
  "a bare 'never executed' claim is flagged");
assert.equal(flagged("There is no seed proof: the migration was not run in this environment.").length, 1,
  "'no seed proof' plus 'was not run' is flagged");
assert.equal(flagged("No evidence the harness was executed anywhere in the tree.").length, 1,
  "'no evidence ... executed' is flagged");

// ---- a recorded attempt grounds the claim ------------------------------------------------------
assert.deepEqual(flagged("The seed script was run but failed: `./seed.sh` returned exit status 1 after 2s."), [],
  "an exit status is a recorded attempt");
assert.deepEqual(flagged("We executed `npm test`; it exited 2, so the suite did not run to completion."), [],
  "'exited 2' is a recorded attempt even next to a 'did not run' phrase");

// ---- an explicit label makes the non-execution honest, not a defect ----------------------------
assert.deepEqual(flagged("The load test was not executed; not attempted in this run for lack of a staging host."), [],
  "a 'not attempted' label in the paragraph clears the claim");

// ---- #127: an environment block (missing prerequisite) is an infra note, not an unrun defect ----
assert.deepEqual(flagged("The type check was not executed: `tsc` command not found in this environment."), [],
  "'command not found' clears the non-execution claim");
assert.deepEqual(flagged("The migration was never run because its database dependency was absent."), [],
  "an absent dependency clears the claim");
assert.deepEqual(flagged("The lint gate did not run; the ruff binary is not installed on the runner."), [],
  "'not installed' clears the claim");
// but a bare non-execution with no environment cause still flags
assert.equal(flagged("The type check was never executed, so types are unverified.").length, 1,
  "a non-execution claim with no environment cause is still flagged");

// ---- ordinary prose and positive execution statements are left alone ---------------------------
assert.deepEqual(flagged("The build was executed and passed on the first attempt."), [],
  "a positive execution statement is not a negative claim");
assert.deepEqual(flagged("The run completed and every documented step ran to completion."), [],
  "'ran to completion' is not a negative claim");

// ---- the label at the top of the document does not cover a later unlabeled claim ----------------
assert.equal(
  flagged("Some steps were not attempted in this run.\n\nThe seed script was never executed and this blocks acceptance.").length,
  1,
  "a label in an earlier paragraph does not clear a later unlabeled claim",
);

console.log("PASS: horde-execution-claim-test");
