// #232: the inbox turn limit counts only insertions that keep a finishing session alive. A long
// session that is still making tool calls keeps receiving peer messages past the limit.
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
const { appendRunHeading } = await jiti.import("../src/ledger/board.ts");
const { addFinding } = await jiti.import("../src/ledger/findings.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
const { registerInbox } = await jiti.import("../src/tool/inbox.ts");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-issue232-"));
const hordeDir = initHordeDir(cwd);
const runId = "R1";
await appendRunHeading(hordeDir, runId, "inbox limit fixture");
const ctx = (actor, attempt = "a1") => ({ hordeDir, runId, actor, attempt });
const f = (await addFinding(hordeDir, runId, "member-1", "a surface at src/x.ts", { concern: "x", concernDef: "component x", concernNew: true })).finding;
let sent = 0;
const send = async () => JSON.parse((await runCollaborationAction(ctx("member-2"), { action: "message", target: `F${f.id}`, to: "member-1", kind: "question", text: `question ${++sent}` })).text);

const hooks = (attempt) => {
  const handlers = new Map();
  registerInbox({ on: (name, fn) => handlers.set(name, fn) }, ctx("member-1", attempt));
  return handlers;
};
const base = { outcome: "completed", context: { canContinue: true } };
const working = { ...base, toolResults: [{ role: "toolResult" }] };
const finishing = { ...base, toolResults: [] };
const ids = (insertion) => insertion?.entries.flatMap((e) => e.details.deliveries.map((d) => d.id)) ?? [];

process.env.PI_HORDE_INBOX_TURNS = "2";
try {
  // Insertions after a turn that made tool calls are not counted: five of them, limit two.
  const long = hooks("long");
  for (let n = 1; n <= 5; n++) {
    const { message } = await send();
    assert.deepEqual(ids(long.get("turn_end")(working)), [message.id], `working turn ${n} receives its message`);
  }

  // The limit is still whole afterwards: two finishing insertions, then silence.
  for (let n = 1; n <= 2; n++) {
    const { message } = await send();
    assert.deepEqual(ids(long.get("turn_end")(finishing)), [message.id], `extra turn ${n} is granted`);
  }
  const late = (await send()).message;
  assert.equal(long.get("turn_end")(finishing), undefined, "a third extra turn is refused");
  assert.equal(long.get("agent_before_settle")(base), undefined, "settling counts as an extra turn too");

  // A session at its limit that goes back to work is delivered to again.
  assert.deepEqual(ids(long.get("turn_end")(working)), [late.id], "a working turn past the limit still receives");

  // A session that only ever finishes is bounded as before.
  const idle = hooks("idle");
  assert.ok(idle.get("agent_before_settle")(base), "first extra turn");
  await send();
  assert.ok(idle.get("agent_before_settle")(base), "second extra turn");
  await send();
  assert.equal(idle.get("agent_before_settle")(base), undefined, "the limit holds for a finishing session");

  // A resumed session's branch holds the entries its earlier attempt already receipted. The new
  // attempt writes a receipt only for an insertion the ledger has no record of.
  const { readEvents, transactEvent } = await jiti.import("../src/ledger/events.ts");
  const receipts = () => readEvents(hordeDir, runId).filter((e) => e.action === "inbox-delivered" || e.action === "tell-delivered").length;
  const branchOf = (insertions) => ({ sessionManager: { getBranch: () => insertions.flatMap((i, n) => i.entries.map((e, k) => ({ ...e, id: `entry-${n}-${k}` }))) } });
  await transactEvent(ctx("operator", "operator"), "tell", (_events, seq) => ({
    payload: { operatorMessage: { id: `O${seq}`, to: ["member-1"], text: "narrow the scope", createdAt: new Date().toISOString(), deliveries: {} } },
  }));
  const first = hooks("first");
  const one = first.get("turn_end")(working);
  assert.deepEqual(one.entries.map((e) => e.customType), ["horde-operator", "horde-inbox"]);
  const before = receipts();
  await first.get("turn_start")({}, branchOf([one]));
  const written = receipts() - before;
  assert.equal(written, ids(one).length, "each insertion is receipted once");
  await first.get("turn_start")({}, branchOf([one]));
  assert.equal(receipts() - before, written, "the same attempt does not receipt twice");

  const resumed = hooks("second");
  await resumed.get("turn_start")({}, branchOf([one]));
  assert.equal(receipts() - before, written, "a resumed attempt writes nothing for entries already receipted");
  await send();
  const two = resumed.get("turn_end")(working);
  await resumed.get("turn_start")({}, branchOf([one, two]));
  assert.equal(receipts() - before, written + ids(two).length, "its own insertions are receipted");

  // After a compaction only blocking threads are repeated in full. The threads this session was
  // already shown are named by id in one entry, which writes no delivery receipt.
  const blocker = JSON.parse((await runCollaborationAction(ctx("member-2"), {
    action: "message", target: `F${f.id}`, to: "member-1", kind: "blocker", text: "the locator is wrong",
  })).text).message;
  const compacting = hooks("compacting");
  const insertions = [];
  for (let next = compacting.get("turn_end")(working); next; next = compacting.get("turn_end")(working)) {
    insertions.push(next);
    await compacting.get("turn_start")({}, branchOf(insertions));
  }
  const delivered = insertions.flatMap(ids);
  const questions = delivered.filter((id) => id.startsWith("Q") && id !== blocker.id);
  assert.ok(delivered.includes(blocker.id) && questions.length > 4, "the session was shown every open thread");
  const inboxReceipts = () => readEvents(hordeDir, runId).filter((e) => e.action === "inbox-delivered").length;
  const peerEntries = (insertion) => insertion.entries.filter((e) => e.customType === "horde-inbox");
  const beforeCompaction = inboxReceipts();

  compacting.get("session_compact")();
  const again = compacting.get("turn_end")(working);
  const [full, reminder, ...rest] = peerEntries(again);
  assert.deepEqual(rest, [], "one full entry and one reminder");
  assert.deepEqual(full.details.deliveries.map((d) => d.id), [blocker.id], "only the blocking thread is delivered again");
  assert.match(full.content, /the locator is wrong/, "the blocking thread is repeated in full");
  assert.doesNotMatch(reminder.content, /question \d/, "a reminder carries no thread text");
  assert.deepEqual(reminder.content.match(/Q\d+/g), questions, "the reminder names every other open thread once");
  await compacting.get("turn_start")({}, branchOf([again]));
  assert.equal(inboxReceipts() - beforeCompaction, 1, "the reminder writes no delivery receipt");
  assert.equal(compacting.get("turn_end")(working), undefined, "the reminder is given once per compaction");

  // A thread that arrives after the compaction is new to the session and is delivered in full.
  const fresh = (await send()).message;
  assert.deepEqual(ids(compacting.get("turn_end")(working)), [fresh.id]);

  // A finishing session's reminder is an extra turn like any other insertion.
  compacting.get("session_compact")();
  const settling = compacting.get("agent_before_settle")(base);
  assert.equal(settling.continue, true, "open threads still keep a compacted session from settling");
  assert.ok(peerEntries(settling).at(-1).content.includes(fresh.id), "the next compaction names the newer thread too");
} finally {
  delete process.env.PI_HORDE_INBOX_TURNS;
}

console.log("PASS: horde-postmortem-issue232-test");
