// #253: a finding filed without idea= was refused with "claim the work before reporting it". A
// member that already held its claim re-claimed, closed and dropped the idea, and never filed.
// The refusal now names the missing parameter and the ideas the caller holds.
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
const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
const { appendRunHeading } = await jiti.import("../src/ledger/board.ts");
const actions = await jiti.import("../src/tool/actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-postmortem-issue253-"));
const hordeDir = initHordeDir(cwd);
const runId = "20261228-160000";
fs.mkdirSync(path.join(hordeDir, "runs", runId), { recursive: true });
fs.writeFileSync(path.join(hordeDir, "runs", runId, "TASK.md"), "Members: 3\n");
await appendRunHeading(hordeDir, runId, "issue 253 fixture");

let call = 0;
const act = (actor, params) => actions.runHordeAction(hordeDir, actor, params, runId, { attempt: "a1", requestId: `act-${++call}` });
const finding = (actor, extra = {}) => act(actor, {
  action: "finding", text: "The locator frame is accepted by name alone\nNo origin check precedes the call at src/a.ts:10.",
  support: "derived", concern: "locator-name-only", concernDef: "frame discovery by name with no origin check", ...extra,
});
const claimNew = async (actor, text) => {
  const idea = await act(actor, { action: "idea", text });
  await act(actor, { action: "claim", id: idea.id });
  return idea.id;
};

await assert.rejects(finding("member-1"), /^Error: horde: finding is missing the idea parameter, the id of the idea this result belongs to\. You hold no idea: claim one, or add and claim one, then repeat the call with idea=<its id>$/);

const first = await claimNew("member-1", "audit the frame locator for sender checks");
await claimNew("member-2", "audit the reply listener for origin pinning");
await assert.rejects(finding("member-1"), new RegExp(`missing the idea parameter.*You hold #${first}: repeat the call with idea=${first}$`), "another member's claim is not offered");

const second = await claimNew("member-1", "enumerate outbound sends with a wildcard target");
await assert.rejects(finding("member-1"), new RegExp(`You hold #${first}, #${second}: repeat the call with idea=<the one this result belongs to>$`));

const filed = await finding("member-1", { idea: first });
assert.match(filed.text, /F\d+/, "the same call with idea= is recorded");

// Bug 4: `done` then `drop` reopened the idea and discarded the done note. The drop is refused,
// the idea stays closed with its note, and its owner can still file under it.
await act("member-1", { action: "done", id: second, note: "three sends audited, one wildcard target" });
await assert.rejects(
  act("member-1", { action: "drop", id: second, text: "to re-claim" }),
  new RegExp(`idea #${second} is already done \\(three sends audited, one wildcard target\\); drop releases an open idea.*finding idea=${second}`),
);
const afterDrop = (await act("member-2", { action: "list" })).text;
assert.match(afterDrop, new RegExp(`#${second} .*three sends audited`), "the closed idea keeps its result note");
assert.match((await finding("member-1", { idea: second, text: "The wildcard target send in the outbound path leaks the token to any embedding frame" })).text, /F\d+/);
const dead = await claimNew("member-2", "probe the legacy bridge for a reachable handler");
await act("member-2", { action: "rule-out", id: dead, note: "bridge is compiled out of this build", unchecked: "none" });
await assert.rejects(act("member-2", { action: "drop", id: dead }), new RegExp(`idea #${dead} is already ruled out`));
const stillOpen = await claimNew("member-2", "trace the reply listener's fallback branch");
assert.match((await act("member-2", { action: "drop", id: stillOpen, text: "out of time" })).text, /Dropped|dropped/, "an open claim still drops");

const { findingRevision, listFindingsForRun } = await jiti.import("../src/ledger/findings.ts");
const { writeCleanStop } = await jiti.import("../src/ledger/run-signals.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
const target = listFindingsForRun(hordeDir, runId).find((entry) => entry.id === filed.id);
const review = async () => JSON.parse((await runCollaborationAction({
  hordeDir, runId, actor: "member-3", attempt: "a1", requestId: `review-${++call}`,
}, {
  action: "review", target: `F${target.id}`, revision: findingRevision(target),
  verdict: "supports", support: "tested", checked: "the locator", unchecked: "", evidenceText: "checked source",
  text: "The result holds with one correction.", correction: "Use the current line number.",
})).text);

const stop = (members) => writeCleanStop(path.join(hordeDir, "runs", runId), {
  runId, members, at: new Date().toISOString(), label: "stop-clean",
});
stop(["member-1"]);
const stopped = await review();
assert.equal(stopped.review.correction, "Use the current line number.");
assert.equal(stopped.message, undefined);
assert.match(stopped.note, /member-1 is wrapping up after stop-clean/);

stop(["member-2"]);
assert.equal((await review()).message.to, "member-1");

console.log(`PASS: issue 253 finding idea hint and drop of a closed idea (${cwd})`);
