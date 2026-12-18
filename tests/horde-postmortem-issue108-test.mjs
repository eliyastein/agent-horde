// #108: a generated post-mortem must not let its own success verdict stand as the run's result
// when the recorded outcome says otherwise. Both POSTMORTEM.md and REPORT.md lead with the
// outcome the runner recorded; the helper's verdict is demoted to an advisory opinion.
import assert from "node:assert/strict";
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
const prompt = await jiti.import("../src/prompt.ts");

// Helper prose that claims success, as the stubbed post-mortem helper would return it.
const helperProse = [
  "## Verdict",
  "",
  "All eight tasks succeeded; the horde answered the benchmark in full.",
  "",
  "## What worked",
  "",
  "- The members coordinated cleanly.",
  "",
  "## Defects in the horde logic",
  "",
  "- None observed.",
].join("\n");

// ---- completed-incomplete: the success claim cannot be the official verdict -------------------
const reconciled = prompt.reconcilePostmortem(helperProse, "completed-incomplete");

assert.match(reconciled, /^## Verdict\n/, "the post-mortem leads with the official verdict");
assert.match(
  reconciled,
  /\*\*completed-incomplete\*\* — every member finished but acceptance stayed incomplete/,
  "the official verdict is the recorded outcome with its gloss",
);
assert.match(reconciled, /## Audit opinion \(advisory\)/, "the helper's verdict is demoted to an advisory opinion");
assert.doesNotMatch(
  reconciled,
  /^## Verdict\n\nAll eight tasks succeeded/m,
  "the success claim is not the official verdict",
);
// The recorded verdict precedes the helper's demoted section.
assert.ok(
  reconciled.indexOf("## Verdict") < reconciled.indexOf("## Audit opinion (advisory)"),
  "the recorded verdict comes before the advisory opinion",
);
// The success prose survives under the advisory heading; it is explained, not deleted.
assert.match(reconciled, /All eight tasks succeeded/, "the helper's narrative is preserved, not dropped");

// ---- REPORT.md shows the same recorded outcome, structured and in the embedded post-mortem ----
const report = prompt.runReportMarkdown({
  id: "R1",
  prompt: "veltrix benchmark",
  count: 3,
  members: [],
  startedAt: 0,
  stopped: false,
  outcome: "completed-incomplete",
  postmortem: reconciled,
  findings: [],
  clusters: [],
  claims: [],
  facts: [],
});
assert.match(report, /^- outcome: completed-incomplete$/m, "REPORT.md records the structured outcome");
assert.match(
  report,
  /## Post-mortem\n\n## Verdict\n\n\*\*completed-incomplete\*\*/,
  "the embedded post-mortem leads with the recorded outcome, not the helper's success claim",
);
assert.doesNotMatch(
  report,
  /## Post-mortem\n\n## Verdict\n\nAll eight tasks succeeded/,
  "REPORT.md does not present the success claim as the official verdict",
);

// ---- solved-run control: a genuine success is rendered without a spurious flag -----------------
const solvedProse = ["## Verdict", "", "The goal was solved.", "", "## What worked", "", "- Everything."].join("\n");
const solved = prompt.reconcilePostmortem(solvedProse, "solved");
assert.match(
  solved,
  /^## Verdict\n\n\*\*solved\*\* — the goal was proposed solved and validated by another member/,
  "a solved run shows the solved outcome as the official verdict",
);
assert.match(solved, /## Audit opinion \(advisory\)/, "the helper's verdict is still demoted on a solved run");
assert.match(solved, /The goal was solved\./, "the solved narrative is preserved");

// ---- outcomeHeadline handles an unrecorded outcome without throwing ---------------------------
assert.match(prompt.outcomeHeadline(undefined), /\*\*unknown\*\* — the runner recorded no final outcome/);
assert.equal(prompt.outcomeHeadline("some-new-code"), "**some-new-code**", "an unglossed code renders bare");

console.log("PASS: horde-postmortem-issue108-test");
