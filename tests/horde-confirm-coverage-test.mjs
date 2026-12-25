// Regression for issue #189: when every member wrote something the answer cites, nobody was
// eligible to confirm it. A confirmation now counts for the cited work its member did not write,
// and the proposal is validated once the confirmations of its revision together cover every
// cited item, so nobody vouches for their own work and the answer can still be validated.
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
const findings = await jiti.import("../src/ledger/findings.ts");
const signals = await jiti.import("../src/ledger/run-signals.ts");
const events = await jiti.import("../src/ledger/events.ts");
const metrics = await jiti.import("../src/ledger/event-metrics.ts");
const actions = await jiti.import("../src/tool/actions.ts");
const solved = await jiti.import("../src/run/solved.ts");
const { newMemberState } = await jiti.import("../src/member.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-confirm-coverage-"));
const hordeDir = files.initHordeDir(cwd);
let call = 0;
let concernN = 0;
const makeRun = async (runId) => {
  const runDir = path.join(hordeDir, "runs", runId);
  fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 3\n");
  await board.appendRunHeading(hordeDir, runId, `confirm coverage fixture ${runId}`);
  return runDir;
};
const act = (runId, actor, params) => actions.runHordeAction(hordeDir, actor, params, runId, { attempt: "a1", requestId: `act-${++call}` });
const file = async (runId, author, text) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true })).finding;
const answerStatus = (runDir) => /^Status: (.*)$/m.exec(fs.readFileSync(path.join(runDir, "ANSWER.md"), "utf8"))?.[1];

// ---- A. three members each wrote one cited finding; two confirmations cover all three -------------
{
  const runId = "20261222-090001";
  const runDir = await makeRun(runId);
  const a = await file(runId, "member-1", "The beacon posts to port 8443\nseen in the capture");
  const b = await file(runId, "member-2", "The beacon carries the device id\ndecoded from the body");
  const c = await file(runId, "member-3", "The beacon retries every 30s\nseen across two hours");
  const fa = `F${a.id}`, fb = `F${b.id}`, fc = `F${c.id}`;
  await act(runId, "member-1", { action: "solved", text: `The beacon posts the device id to port 8443 every 30s (${fa}, ${fb}, ${fc})` });
  const first = signals.readSolved(runDir).revision;

  await assert.rejects(act(runId, "member-1", { action: "confirm-solved", text: "mine" }), /the proposer cannot validate their own proposal/);

  const m2 = await act(runId, "member-2", { action: "confirm-solved", text: "port and retry reproduced", revision: first });
  assert.equal(m2.confirmation, "partial");
  assert.match(m2.text, new RegExp(`for the cited work you did not write \\(${fa}, ${fc}\\)`));
  assert.match(m2.text, new RegExp(`a member who did not write ${fb} confirms it`));
  assert.equal(signals.readSolvedState(runDir).confirm, undefined, "a partial confirmation does not validate");
  assert.match(fs.readFileSync(path.join(hordeDir, "BOARD.md"), "utf8"), new RegExp(`${fb} still needs a confirmation from a member who did not write it`));

  // Confirming again adds nothing the member did not already cover.
  const again = await act(runId, "member-2", { action: "confirm-solved", text: "still holds", revision: first });
  assert.equal(again.confirmation, "partial");
  assert.equal(signals.readSolvedState(runDir).confirm, undefined, "the same member cannot cover its own finding by repeating");

  // A new revision of the proposal drops the earlier revision's partial confirmations.
  const reopened = signals.reopenSolved(runDir, runId, signals.readSolved(runDir), "re-pinned for the test");
  const m3 = await act(runId, "member-3", { action: "confirm-solved", text: "device id decoded", revision: reopened.revision });
  assert.equal(m3.confirmation, "partial", "member-2's confirmation of the earlier revision does not count");
  assert.match(m3.text, new RegExp(`a member who did not write ${fc} confirms it`));

  const done = await act(runId, "member-2", { action: "confirm-solved", text: "port and retry reproduced", revision: reopened.revision });
  assert.equal(done.confirmation, "credited");
  assert.match(done.text, /Validated the SOLVED proposal together with member-3/);
  assert.equal(signals.readSolvedState(runDir).confirm?.member, "member-2");
  assert.equal(answerStatus(runDir), "validated by member-2 with member-3, each confirming the cited work they did not write");

  // Finalize rewrites ANSWER.md from the settled state; the partial confirmer stays named.
  const finalize = await jiti.import("../src/run/finalize.ts");
  const { newMemberState } = await jiti.import("../src/member.ts");
  process.env.PI_HORDE_POSTMORTEM = "off";
  process.env.PI_HORDE_DELIVERABLE = "off";
  process.env.PI_HORDE_CLEANUP = "off";
  const finalRun = {
    id: runId, hordeDir, runDir, prompt: "p", count: 3, cwd,
    members: [1, 2, 3].map((n) => Object.assign(newMemberState(n), { status: "done", endCause: "completed" })),
    startIdeaId: 0, startClosedIdeaIds: [], startFactId: 0, startedAt: Date.now(), stopped: false, cleanStopNames: [],
    controller: new AbortController(), controllers: new Map(), procs: new Map(), resets: [],
  };
  const swarm = { id: runId, dir: undefined, hordeDir, cwd, prompt: "p", hordes: 1, count: 3, startedAt: finalRun.startedAt, runs: [finalRun] };
  await finalize.finalizeRun({ disposed: false, active: swarm, pi: { sendMessage: () => {} } }, swarm, finalRun);
  assert.equal(finalRun.solvedValidatedBy, "member-2");
  // The cited findings have no reviews, so acceptance is incomplete and the status is annotated.
  assert.match(answerStatus(runDir), /^peer-confirmed by member-2 with member-3; acceptance incomplete/, "finalize keeps the joined confirmer");

  const counted = metrics.solvedConfirmations(events.readEvents(hordeDir, runId), reopened.revision);
  assert.deepEqual(counted.credited, ["member-2"]);
  assert.deepEqual(counted.partial, ["member-3"]);
  assert.deepEqual(counted.stale, ["member-2", "member-2"], "both confirmations of the earlier revision are stale");
}

// ---- B. a member who wrote every cited item covers nothing and is refused --------------------------
{
  const runId = "20261222-090002";
  const runDir = await makeRun(runId);
  const b = await file(runId, "member-2", "The loader pins no certificate\nchecked the TLS config");
  await act(runId, "member-1", { action: "solved", text: `The loader accepts any certificate (F${b.id})` });
  await assert.rejects(
    act(runId, "member-2", { action: "confirm-solved", text: "mine holds" }),
    new RegExp(`you wrote every item this answer cites \\(F${b.id}\\), so your confirmation covers none of it`),
  );
  assert.equal(signals.readSolvedState(runDir).confirm, undefined);
  const m3 = await act(runId, "member-3", { action: "confirm-solved", text: "reproduced the handshake" });
  assert.equal(m3.confirmation, "credited", "a member who wrote none of the cited work validates outright");
}

// ---- C. after discovery, the parent asks the member who can cover what is left -------------------
// The other members finished before the answer was proposed: member-2's confirmation covers only the
// work it did not write, and member-3, the one member left who did not write member-2's finding, has
// to be asked or the answer commits unvalidated.
{
  const validation = await jiti.import("../src/run/answer-validation.ts");
  const collaboration = await jiti.import("../src/ledger/collaboration.ts");
  const { newMemberState } = await jiti.import("../src/member.ts");
  const runId = "20261222-090003";
  const runDir = await makeRun(runId);
  const a = await file(runId, "member-1", "Line totals drop the cents\nseen in price.js");
  const b = await file(runId, "member-2", "The coupon is refused on its expiry day\nseen in discount.js");
  const c = await file(runId, "member-3", "The region lookup is case-sensitive\nseen in tax.js");
  const [fa, fb, fc] = [a, b, c].map((f) => `F${f.id}`);
  await act(runId, "member-1", { action: "solved", text: `Three defects (${fa}, ${fb}, ${fc})` });
  const revision = signals.readSolved(runDir).revision;
  const members = [1, 2, 3].map((n) => Object.assign(newMemberState(n), { status: "done", endCause: "completed" }));
  const launch = { run: { id: runId, hordeDir, runDir, members, count: 3 }, state: { disposed: false } };
  const requests = () => collaboration.openMessages(collaboration.collaborationState(hordeDir, runId)).filter((m) => m.sender === "parent" && m.target === "answer");

  // While members run the pending-answer hint reaches them, so the live scheduler asks nobody; the
  // repair scheduler, after discovery, does. The first ask goes to a member who can cover the most:
  // either non-proposer covers two of three.
  const schedule = await jiti.import("../src/run/schedule.ts");
  await schedule.scheduleCollaboration(launch, { settleMs: 0, liveOnly: true });
  assert.equal(requests().length, 0, "the live scheduler leaves validation to the hint");
  await schedule.scheduleCollaboration(launch, { settleMs: 0, liveOnly: false });
  assert.equal(requests().length, 1, "one validation request at a time");
  assert.equal(requests()[0].to, "member-2", "ties go to roster order");
  await validation.assignAnswerValidation(launch);
  assert.equal(requests().length, 1, "an open request is not repeated");

  // member-2 confirms for the work it did not write; the scheduler closes its request and asks member-3.
  await act(runId, "member-2", { action: "confirm-solved", text: "price and tax reproduced", revision });
  await validation.assignAnswerValidation(launch);
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].to, "member-3", "the request moves to the member who can cover what is left");
  assert.match(requests()[0].text, new RegExp(`still uncovered by any confirmation: ${fb}, of which you can cover ${fb}`));
  assert.match(requests()[0].text, new RegExp(`confirm-solved' with revision=${revision}`));

  // member-3 completes the coverage; its request is closed and nothing new is asked.
  const done = await act(runId, "member-3", { action: "confirm-solved", text: "discount reproduced", revision });
  assert.equal(done.confirmation, "credited");
  assert.deepEqual(signals.readSolvedState(runDir).confirm.joined, ["member-2"], "the confirmation records whose coverage it completed");
  assert.equal(signals.validatedStatus("member-3", ["member-2"]), "validated by member-3 with member-2, each confirming the cited work they did not write");
  assert.equal(signals.validatedStatus("member-3", []), "validated by member-3");
  await validation.assignAnswerValidation(launch);
  assert.equal(requests().length, 0, "a validated answer leaves no validation request open");

  // The picker never asks the proposer, a member that already confirmed, or one who wrote every uncovered item.
  const gap = { proposal: { member: "member-1" }, owners: new Map([[fa, "member-1"], [fb, "member-2"], [fc, "member-3"]]), confirmed: new Set(), remaining: [fb] };
  assert.equal(validation.pickAnswerValidator(members, gap, new Map())?.name, "member-3");
  assert.equal(validation.pickAnswerValidator(members, { ...gap, confirmed: new Set(["member-3"]) }, new Map()), undefined, "only member-2 is left, and it wrote the uncovered item");
  assert.equal(validation.pickAnswerValidator(members, { ...gap, remaining: [fa, fc] }, new Map([["member-2", 2]]))?.name, "member-2", "covering more beats a lighter load");
  assert.equal(validation.pickAnswerValidator(members, { ...gap, owners: new Map(), remaining: [] }, new Map([["member-2", 1]]))?.name, "member-3", "with nothing cited, the lightest load goes first");
}

fs.rmSync(cwd, { recursive: true, force: true });

// ---- D. with nobody else running, an answer another member can validate is not committed ----------
// Committing stops the run, and a stopped run gets no repair phase, so the validation request in C
// could never be sent: the answer committed unvalidated the moment it was proposed.
{
  // Finalize in A archived the shared ledgers; the solved action reads IDEAS.md.
  files.initHordeDir(cwd);
  const runId = "20261222-090004";
  const runDir = await makeRun(runId);
  const a = await file(runId, "member-1", "The beacon posts to port 8443\nseen in the capture");
  const b = await file(runId, "member-2", "The beacon carries the device id\ndecoded from the body");
  await act(runId, "member-1", { action: "solved", text: `The beacon posts the device id to port 8443 (F${a.id}, F${b.id})` });
  const members = [1, 2, 3].map((n) => newMemberState(n));
  members[0].status = "running";
  members[1].status = "done";
  members[2].status = "done";
  const run = {
    id: runId, hordeDir, runDir, prompt: "p", count: 3, cwd, members, startIdeaId: 0, startClosedIdeaIds: [], startFactId: 0,
    startedAt: Date.now(), stopped: false, cleanStopNames: [], controller: new AbortController(), controllers: new Map(), procs: new Map(), resets: [],
  };
  const notes = [];
  const ctx = { ui: { notify: (text) => notes.push(text) }, hasUI: false };
  solved.checkSolved(run, ctx);
  assert.equal(run.solvedCommitted, false, "the unvalidated answer is left pending for the repair phase");
  assert.equal(run.stopped, false, "and the run is not stopped, so the repair phase runs");
  const boardText = () => fs.readFileSync(path.join(hordeDir, "BOARD.md"), "utf8");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  await settle();
  // member-3 wrote neither cited finding, so its confirmation alone validates the answer.
  assert.match(boardText(), /SOLVED proposal by member-1 is not validated and no other member is running; once discovery ends, member-3 is asked to confirm or contest it/);
  solved.checkSolved(run, ctx);
  await settle();
  assert.equal(boardText().match(/once discovery ends, member-3 is asked/g).length, 1, "the notice is posted once");

  // With repair rounds disabled nothing would ask, so the answer commits unvalidated as before.
  process.env.PI_HORDE_REPAIR_ROUNDS = "0";
  try {
    solved.checkSolved(run, ctx);
  } finally {
    delete process.env.PI_HORDE_REPAIR_ROUNDS;
  }
  assert.equal(run.solvedCommitted, true);
  assert.equal(run.solvedValidatedBy, undefined);
}

// ---- E. an answer nobody else could validate commits at once ------------------------------------
{
  const runId = "20261222-090005";
  const runDir = await makeRun(runId);
  const a = await file(runId, "member-2", "The beacon posts to port 8443\nseen in the capture");
  await act(runId, "member-1", { action: "solved", text: `The beacon posts to port 8443 (F${a.id})` });
  const members = [1, 2].map((n) => newMemberState(n));
  members[0].status = "running";
  members[1].status = "done";
  const run = {
    id: runId, hordeDir, runDir, prompt: "p", count: 2, cwd, members, startIdeaId: 0, startClosedIdeaIds: [], startFactId: 0,
    startedAt: Date.now(), stopped: false, cleanStopNames: [], controller: new AbortController(), controllers: new Map(), procs: new Map(), resets: [],
  };
  solved.checkSolved(run, { ui: { notify: () => {} }, hasUI: false });
  assert.equal(run.solvedCommitted, true, "member-2 wrote the only cited finding, so there is nobody to wait for");
}

console.log("PASS: confirm-solved validates once confirmations cover every cited item (#189)");
