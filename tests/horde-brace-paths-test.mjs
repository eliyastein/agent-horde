// A finding that cites a shell brace list of files (`dir/{a.ts,b.html}`) has each file checked on
// its own: the literal brace text is never a path, so it must not be reported missing.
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
const { artifactRefPaths, reportConsistencyWarnings } = await jiti.import("../src/citations.ts");

assert.deepEqual(artifactRefPaths("a/b/c.txt"), ["a/b/c.txt"], "a plain path is itself");
assert.deepEqual(artifactRefPaths("a/{x.ts, y.html}"), ["a/x.ts", "a/y.html"], "a brace list names one path per item");
assert.deepEqual(artifactRefPaths("a/{x,y}/out.json"), ["a/x/out.json", "a/y/out.json"], "a list mid-path keeps the tail");
assert.deepEqual(artifactRefPaths("a/member-{1..6}/log"), [], "a range is shorthand, not a path");
assert.deepEqual(artifactRefPaths("a/{x,{y,z}}"), [], "nested braces are not expanded");
assert.deepEqual(artifactRefPaths("a/{only}"), [], "a single-item brace is not a list");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-brace-paths-"));
const hordeDir = initHordeDir(cwd);
const rig = path.join(hordeDir, "runs", "R1", "artifacts", "rig");
fs.mkdirSync(rig, { recursive: true });
fs.writeFileSync(path.join(rig, "entry.ts"), "x");
fs.writeFileSync(path.join(rig, "drive.mjs"), "x");
fs.writeFileSync(
  path.join(hordeDir, "FINDINGS.md"),
  [
    "# Findings", "", "## Run R1 (2026-01-01 00:00:00): p", "",
    "### 00:00:10 member-1 [F1]",
    "rig reproduces it  support=tested  concern=flag",
    "Repro: .horde/runs/R1/artifacts/rig/{entry.ts,drive.mjs,RESULTS.json} and .horde/runs/R1/artifacts/rig/member-{1..3}/log",
    "",
  ].join("\n"),
);
const findings = parseFindings(fs.readFileSync(path.join(hordeDir, "FINDINGS.md"), "utf-8")).filter((f) => f.runId === "R1");
assert.equal(findings.length, 1);
const missing = reportConsistencyWarnings({ hordeDir, id: "R1", cwd }, findings, clusterFindings(findings), [])
  .filter((warning) => warning.includes("artifact path is missing"));
assert.deepEqual(
  missing,
  ["F1 artifact path is missing: .horde/runs/R1/artifacts/rig/RESULTS.json"],
  "only the listed file that is absent is reported, by its own path",
);
fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: horde-brace-paths-test");
