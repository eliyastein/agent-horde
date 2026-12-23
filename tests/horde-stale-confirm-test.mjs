// #118: a confirm-solved bound to a superseded answer revision is reported as stale, not credited,
// so the confirmation count cannot contradict the `solved:` line when a later proposal dropped the
// validation.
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
const { solvedConfirmations } = await jiti.import("../src/ledger/event-metrics.ts");
const { runReportMarkdown } = await jiti.import("../src/prompt.ts");

const confirm = (actor, revision, confirmation) => ({
  action: "confirm-solved", actor, outcome: "applied",
  payload: { input: { action: "confirm-solved", revision }, result: confirmation ? { confirmation } : {} },
});
const OLD = "eeceaf06", CUR = "44ea4e0d";
const log = [confirm("member-4", OLD), confirm("member-6", OLD, "additional")];

// Without a current revision, behaviour is unchanged (every confirm counts).
assert.deepEqual(solvedConfirmations(log), { credited: ["member-4"], additional: ["member-6"], partial: [], stale: [] });

// With the current revision, confirms on the old revision are stale, none credited.
assert.deepEqual(solvedConfirmations(log, CUR), { credited: [], additional: [], partial: [], stale: ["member-4", "member-6"] });

// A mix: one confirm at the current revision is credited, the old one is stale.
const mixed = [confirm("member-2", CUR), confirm("member-4", OLD)];
assert.deepEqual(solvedConfirmations(mixed, CUR), { credited: ["member-2"], additional: [], partial: [], stale: ["member-4"] });

// The report does not contradict itself: an unvalidated solve shows no credit and names the stale confirms.
const report = runReportMarkdown({
  id: "R1", prompt: "p", count: 4, members: [], startedAt: 0, stopped: false,
  outcome: "completed-incomplete", acceptance: "incomplete",
  solved: { member: "member-1", revision: CUR, text: "the answer", at: "t" },
  solvedValidatedBy: undefined,
  solvedConfirmations: solvedConfirmations(log, CUR),
  findings: [], clusters: [], claims: [], facts: [],
});
assert.match(report, /- solved: member-1 proposed the goal answered \(unvalidated; no other member confirmed it\)/);
assert.match(report, /- confirm-solved: none credited/, "no confirm is credited at the current revision");
assert.match(report, /- confirm-solved \(stale\): member-4, member-6 confirmed a superseded answer revision/);
assert.doesNotMatch(report, /- confirm-solved: credited/, "a stale confirm is never reported as a standing credit");

console.log("PASS: horde-stale-confirm-test");
