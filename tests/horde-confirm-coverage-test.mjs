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
  assert.match(fs.readFileSync(path.join(hordeDir, "BOARD.md"), "utf8"), new RegExp(`${fb} still need a confirmation from a member who did not write them`));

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

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: confirm-solved validates once confirmations cover every cited item (#189)");
