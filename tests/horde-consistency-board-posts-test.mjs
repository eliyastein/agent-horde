// #94 item 6 and #95 defect 3: a board post that lands after the last finding, or one that
// asserts its own coverage is complete, is preserved in the report but is not in the finding
// ledger and is not the coverage the report derives at finalize. reportConsistencyWarnings now
// flags both so neither reads as settled.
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
const { parseFindings } = await jiti.import("../src/ledger/findings.ts");
const { clusterFindings } = await jiti.import("../src/ledger/clusters.ts");
const { reportConsistencyWarnings } = await jiti.import("../src/citations.ts");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-consistency-board-"));
const hordeDir = initHordeDir(cwd);
fs.writeFileSync(
  path.join(hordeDir, "FINDINGS.md"),
  ["# Findings", "", "## Run R1 (2026-01-01 00:00:00): p", "", "### 00:00:10 member-1 [F1]", "flag found  support=sourced  concern=flag", ""].join("\n"),
);
fs.writeFileSync(
  path.join(hordeDir, "BOARD.md"),
  [
    "# Board",
    "",
    "## Run R1 (2026-01-01 00:00:00): p",
    "",
    "### 00:00:05 member-2",
    "FINAL COVERAGE: every finding reviewed and supported.",
    "",
    "### 00:00:08 member-3",
    "Working on the enumeration; nothing settled yet.",
    "",
    "### 00:02:00 member-4",
    "A final per-file audit with a correction to the running total.",
    "",
    "### 00:02:10 member-5",
    "member-5 repair: reviewed F17 at V431 (E431); Q406 responded, A178 needs no republish.",
    "",
    "### 00:02:20 member-6",
    "SOLVED proposed by member-6: five chains reach an impact class; another member must validate.",
    "",
    "### 00:02:30 member-7",
    "#19 ruled out with evidence T30 (settled); the group-join path is inert.",
    "",
    "### 00:02:40 member-8",
    "#18 done -> F25 (low); baseline unchanged, nothing new to re-review.",
    "",
    "### 00:03:00 parent",
    "a parent notice, not a member result",
    "",
  ].join("\n"),
);

const findings = parseFindings(fs.readFileSync(path.join(hordeDir, "FINDINGS.md"), "utf-8")).filter((f) => f.runId === "R1");
const run = { hordeDir, id: "R1", cwd };
const warnings = reportConsistencyWarnings(run, findings, clusterFindings(findings), []);
const joined = warnings.join("\n");

// The late member post (after the last finding) is flagged as not in the finding ledger.
assert.match(joined, /board post by member-4 after the last finding is in the report but not the finding ledger/, "late post is flagged");
// The member coverage claim is flagged as unverified prose, even though it predates the last finding.
assert.match(joined, /board post by member-2 claims complete coverage; coverage is derived at finalize/, "coverage claim is flagged");

// The parent post is not a member result, and an ordinary member post makes no claim: neither is flagged.
assert.doesNotMatch(joined, /board post by parent/, "a parent post is not flagged");
assert.doesNotMatch(joined, /board post by member-3/, "an ordinary member post is not flagged");
// member-2's early post is not a late post; member-4's audit does not claim coverage.
assert.doesNotMatch(joined, /board post by member-2 after the last finding/, "an early post is not a late post");
assert.doesNotMatch(joined, /board post by member-4 claims complete coverage/, "a post without a coverage claim is not flagged for coverage");

// #117: a late post that cites a V#/Q#/E# record, or is a solve-lifecycle note, belongs where it is
// and is not flagged as an orphaned result.
assert.doesNotMatch(joined, /board post by member-5 after the last finding/, "a late post citing V#/Q#/E# records is not flagged");
assert.doesNotMatch(joined, /board post by member-6 after the last finding/, "a solve-lifecycle board post is not flagged");
assert.doesNotMatch(joined, /board post by member-7 after the last finding/, "an idea-closure note citing an idea and a fact is not flagged");
assert.doesNotMatch(joined, /board post by member-8 after the last finding/, "an idea-done note citing a finding is not flagged");

console.log("PASS: horde-consistency-board-posts-test");
