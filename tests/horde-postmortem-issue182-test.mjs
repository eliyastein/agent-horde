// Regression for issue #182 (sibling of #172): a finding or deliverable that cites a resource
// carried from an earlier run is not flagged "cites missing resource" or struck from the
// deliverable. The resource-citation existence check resolves against the whole registry, not only
// the resources this run touched.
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
const citations = await jiti.import("../src/citations.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue182-"));
const hordeDir = files.initHordeDir(cwd);

// R1 is claimed in an earlier run; this run cites it without claiming it again.
const priorRun = "20261206-120000";
const thisRun = "20261214-230000";
for (const runId of [priorRun, thisRun]) {
  fs.mkdirSync(path.join(hordeDir, "runs", runId, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(hordeDir, "runs", runId, "TASK.md"), "Members: 2\n");
  await board.appendRunHeading(hordeDir, runId, `run ${runId}`);
}
const carried = (await actions.runHordeAction(hordeDir, "member-1", { action: "resource", name: "carried lab", note: "server on 127.0.0.1:8900" }, priorRun, { attempt: "a0", requestId: "r0" })).id;

const run = { cwd, runDir: path.join(hordeDir, "runs", thisRun), hordeDir, id: thisRun };
const touchedThisRun = []; // this run touched no resource of its own

// The deliverable cites the carried resource; it is neither a blocking citation nor struck.
const text = `The capability reproduces on R${carried}; R777 does not exist.`;
const blocking = citations.blockingCitations(run, text, touchedThisRun, []);
const tokens = blocking.map((b) => b.token);
assert.ok(!tokens.includes(`R${carried}`), `a carried resource must not be struck: ${JSON.stringify(tokens)}`);
assert.ok(tokens.includes("R777"), "a genuinely missing resource is still flagged");

const warn = citations.generatedArtifactWarnings(run, "deliverable", text, touchedThisRun, []);
assert.ok(!warn.some((w) => w.includes(`cites missing resource R${carried}`)), `carried resource not a warning: ${warn.join(" | ")}`);
assert.ok(warn.some((w) => w.includes("cites missing resource R777")), "the missing one still warns");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 182 carried-resource citation is not flagged or struck");
