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

// ---- #232: a run whose findings were all read or derived executed nothing --------------------
{
  const claim = "This is desk research: the collection step was not executed and no mechanism was run.";
  const withFindings = (supports) =>
    citations.generatedArtifactWarnings({ cwd, runDir }, "DELIVERABLE.md", claim, [], supports.map((support, n) => ({ id: n + 1, support, body: "", title: "t" })))
      .filter((w) => w.includes("not executed"));
  assert.equal(flagged(claim).length, 1, "the fixture sentence is one the check flags");
  assert.deepEqual(withFindings(["sourced", "derived"]), [], "with only sourced and derived findings the sentence states the method");
  assert.equal(withFindings(["sourced", "tested"]).length, 1, "one executed finding and the check applies again");
  assert.equal(withFindings(["reproduced"]).length, 1);
}

// ---- #232: web-convention file names are not existence-checked ----------------------------------
{
  const paths = await jiti.import("../src/citation-paths.ts");
  assert.deepEqual(paths.citedDataFiles("The site serves no ads.txt, app-ads.txt or sellers.json; robots.txt and sitemap.xml return 404."), []);
  assert.deepEqual(paths.citedDataFiles("See capture.json and `notes.txt`; ads.txt was absent."), ["notes.txt", "capture.json"], "ordinary data files are still checked");
  assert.deepEqual(paths.citedDataFiles("Saved under artifacts/ads.txt for the record."), ["artifacts/ads.txt"], "a path to such a file under a run root is still checked");
  assert.deepEqual(paths.citedDataFiles("pack at artifacts/evidence-nuviad-oxil… origin=1"), [], "a path cut by the note's length cap is not checked");
  assert.deepEqual(paths.citedDataFiles("pack at artifacts/evidence-nuviad.md, then more…"), ["artifacts/evidence-nuviad.md"], "a whole path earlier in a cut note still is");
}

// ---- #232: an amendment note's quoted ids are not citations -------------------------------------
{
  const body = "Report 139 names the investor.\nAmended 23:11:55 by member-2: Remove unregistered R139 token; cite Report 139 by name";
  assert.deepEqual(citations.resourceCitations(body), [139], "the raw body still contains the token");
  assert.deepEqual(citations.resourceCitations(citations.withoutAmendNotes(body)), [], "the note line is dropped before the scan");
  assert.deepEqual(citations.resourceCitations(citations.withoutAmendNotes("Uses R4 for the quotes.\nAmended 10:00:00 by member-1: typo")), [4], "a citation in the finding's own text is kept");
  assert.equal(citations.withoutAmendNotes("Amended and extended R7 in prose."), "Amended and extended R7 in prose.", "only the note format is dropped");
  const finding = (text) => ({ id: 124, title: "t", body: text, concern: "c", support: "sourced" });
  const missing = (text) => citations.reportConsistencyWarnings({ cwd, runDir, hordeDir: cwd }, [finding(text)], [], []).filter((w) => w.includes("missing resource"));
  assert.deepEqual(missing(body), [], "the report does not flag an id quoted by an amendment note");
  assert.deepEqual(missing("Quotes are in R139."), ["F124 cites missing resource R139"], "a citation in the finding's text is still flagged");
}

console.log("PASS: horde-execution-claim-test");
