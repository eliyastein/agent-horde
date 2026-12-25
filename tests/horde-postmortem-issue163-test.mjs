// #163: a dropped idea goes back to the pool with no note, and its reason went only to the board.
// Three members in turn claimed one idea and diagnosed the same missing capability. The reason now
// shows on the open idea in 'horde list' and on the next claim's receipt.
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
const board = await jiti.import("../src/ledger/board.ts");
const actions = await jiti.import("../src/tool/actions.ts");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-163-"));
try {
  const hordeDir = initHordeDir(cwd);
  const runId = "20261225-150000";
  fs.mkdirSync(path.join(hordeDir, "runs", runId), { recursive: true });
  await board.appendRunHeading(hordeDir, runId, "dropped idea fixture");
  let call = 0;
  const act = (member, params, run = runId) => actions.runHordeAction(hordeDir, member, params, run, { attempt: "a1", requestId: `call-${++call}` });
  const line = async (id) => (await act("member-4", { action: "list" })).text.split("\n").find((entry) => entry.startsWith(`#${id} `));

  const popup = (await act("member-1", { action: "idea", text: "Probe popup opener behaviour after a cross-site navigation" })).id;
  const other = (await act("member-1", { action: "idea", text: "Measure referrer trimming on the image beacon requests" })).id;

  // ---- A: a first claim, and an idea never dropped, carry no note ---------------------------------
  const first = await act("member-3", { action: "claim", id: popup });
  assert.doesNotMatch(first.text, /was dropped/);
  assert.doesNotMatch(await line(popup), /dropped by/);

  // ---- B: after a drop, the open idea shows the reason in the list and on the next claim ---------
  await act("member-3", { action: "drop", id: popup, text: "popups need trusted activation; no input domain exists here" });
  assert.equal(await line(popup), `#${popup} [ ] Probe popup opener behaviour after a cross-site navigation (dropped by member-3: popups need trusted activation; no input domain exists here)`);
  assert.doesNotMatch(await line(other), /dropped by/, "an idea nobody dropped is listed as before");
  const second = await act("member-2", { action: "claim", id: popup });
  assert.ok(
    second.text.endsWith(
      `\nNote: #${popup} was dropped once in this run (member-3: popups need trusted activation; no input domain exists here). ` +
        "Start from that: if the same obstacle still holds, do not diagnose it again. Record it once with 'horde fact', unless a fact " +
        "already states it, so the next member reads it there, and take other work.",
    ),
    second.text,
  );
  assert.doesNotMatch(await line(popup), /dropped by/, "a held idea is not annotated; its holder has the reason");

  // ---- C: a second drop: both reasons on the claim, the latest in the list; a drop with no reason
  await act("member-2", { action: "drop", id: popup });
  assert.match(await line(popup), /\(dropped by member-2: no reason given\)$/);
  const third = await act("member-4", { action: "claim", id: popup });
  assert.match(third.text, new RegExp(`#${popup} was dropped 2 times in this run \\(member-3: popups need trusted activation; no input domain exists here; member-2: no reason given\\)\\.`));

  // ---- D: a refused drop is not a drop; another run's drops are not this run's --------------------
  await assert.rejects(act("member-3", { action: "drop", id: other, text: "not mine to drop" }), /only the member who added it or its claimant can drop it/);
  await act("member-1", { action: "claim", id: other });
  await act("member-1", { action: "drop", id: other, note: "beacon host is unreachable from this sandbox" });
  const reclaimed = await act("member-2", { action: "claim", id: other });
  assert.match(reclaimed.text, /was dropped once in this run \(member-1: beacon host is unreachable from this sandbox\)/, "the refused drop is not counted, and a reason given in note is read");
  const laterRun = "20261225-160000";
  fs.mkdirSync(path.join(hordeDir, "runs", laterRun), { recursive: true });
  await act("member-2", { action: "drop", id: other, text: "handing back" });
  const fresh = await act("member-3", { action: "claim", id: other }, laterRun);
  assert.doesNotMatch(fresh.text, /was dropped/, "a later run starts with no drop history");
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
console.log("PASS: horde-postmortem-issue163-test");
