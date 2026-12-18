// #103 ask 2: a repair attempt that is killed must not relabel a completed discovery. The report
// shows discovery completed and the repair attempt stopped, keeping the discovery summary.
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
const { newMemberState } = await jiti.import("../src/member.ts");
const { summaryMarkdown } = await jiti.import("../src/prompt.ts");

const base = (n) => Object.assign(newMemberState(n), { startedAt: Date.now() - 1000, endedAt: Date.now() });
const run = (members) => ({ id: "20261128-204007", prompt: "benchmark", startedAt: Date.now() - 2000, members });

// A member that completed discovery, then had a repair attempt killed on budget.
const killedRepair = Object.assign(base(3), {
  status: "stopped",
  endCause: "killed",
  summaryIncomplete: true,
  repairs: 1,
  repairStopReason: "time",
  finalText: "",
  discovery: { finalText: "Filed eight source reviews and proposed the final answer.", endCause: "completed", summaryIncomplete: false },
});
const md = summaryMarkdown(run([killedRepair]), Date.now());
assert.match(md, /end: completed \(discovery\); repair attempt stopped: time/, "discovery and repair are reported separately");
assert.match(md, /Filed eight source reviews and proposed the final answer\./, "the discovery summary is preserved");
assert.doesNotMatch(md, /summary unavailable|stopped before finishing/, "the member is not rendered as a killed member with no summary");
assert.doesNotMatch(md, /^end: killed/m, "discovery completion is not overwritten by the repair kill");

// A genuine hard kill with no completed discovery still reports as stopped/incomplete.
const hardKilled = Object.assign(base(1), { status: "stopped", endCause: "killed", summaryIncomplete: true, finalText: "" });
const md2 = summaryMarkdown(run([hardKilled]), Date.now());
assert.match(md2, /summary unavailable; member was stopped before finishing/, "a true kill without completed discovery is unchanged");

// A member that completed discovery and finished its repair cleanly reports normally.
const cleanRepair = Object.assign(base(2), {
  status: "done",
  endCause: "completed",
  repairs: 1,
  finalText: "Reviewed the two requests; no revision needed.",
  discovery: { finalText: "discovery summary", endCause: "completed", summaryIncomplete: false },
});
const md3 = summaryMarkdown(run([cleanRepair]), Date.now());
assert.match(md3, /Reviewed the two requests; no revision needed\./, "a completed repair shows its own final summary");
assert.doesNotMatch(md3, /repair attempt stopped/, "a completed repair is not reported as stopped");

console.log("PASS: horde-report-discovery-test");
