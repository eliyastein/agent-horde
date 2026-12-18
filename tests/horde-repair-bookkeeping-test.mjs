// #103 ask 1: once the answer is validated, the scheduler closes the confirmation responses it
// leaves behind instead of respawning their senders to acknowledge a response that changed
// nothing. A thread that demands a revision, one still awaiting its recipient, or a response bound
// to a different revision is left for a worker. bookkeepingClosures is the decision that gates the
// spawn: the threads it returns are resolved before eligibleMembers runs, so their senders drop out.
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
const { bookkeepingClosures } = await jiti.import("../src/run/repair.ts");
const { projectCollaboration, openMessages } = await jiti.import("../src/ledger/collaboration.ts");

const SOLVED = "rev-3";
const msg = (id, over = {}) => ({
  id,
  sender: "member-3",
  to: "member-1",
  kind: "review-request",
  target: "A1",
  revision: SOLVED,
  blocking: false,
  state: "responded",
  responseRevision: SOLVED,
  ...over,
});

// Two confirmation responses at the validated revision, awaiting closure.
const confirm1 = msg("C1");
const confirm2 = msg("C2", { to: "member-2" });
// A genuine revision request: blocking, so it calls for work.
const revisionRequest = msg("R1", { blocking: true, target: "answer" });
// A response bound to an earlier revision concerns an older answer; keep it open.
const olderRevision = msg("O1", { responseRevision: "rev-2" });
// A review still awaiting its recipient's response; keep it open.
const awaiting = msg("W1", { state: "delivered", responseRevision: undefined });
// An already-resolved thread; openMessages drops it either way.
const done = msg("D1", { state: "resolved" });

const state = { messages: [confirm1, confirm2, revisionRequest, olderRevision, awaiting, done] };

// ---- with the answer validated, only the two confirmations close ------------------------------
const closed = bookkeepingClosures(state, SOLVED);
const ids = closed.map((m) => m.id).sort();
assert.deepEqual(ids, ["C1", "C2"], "both confirmation responses at the validated revision are closed");
assert.ok(!ids.includes("R1"), "a blocking revision request still triggers a worker");
assert.ok(!ids.includes("O1"), "a response on an older revision is left open");
assert.ok(!ids.includes("W1"), "a review still awaiting its recipient is left open");
assert.ok(!ids.includes("D1"), "an already-resolved thread is not re-closed");

// ---- nothing closes before the answer is validated --------------------------------------------
assert.deepEqual(bookkeepingClosures(state, undefined), [], "no closures until the answer is validated");

// ---- a run whose only open thread is a revision request closes nothing -------------------------
assert.deepEqual(bookkeepingClosures({ messages: [revisionRequest] }, SOLVED), [], "a revision request is never bookkeeping");

// ---- the scheduler's close event resolves the thread through the real projection ---------------
// closeConfirmedBookkeeping emits a "repair-closed" event carrying a resolve transition; the
// projection keys off the transition payload, not the event name, so the thread drops out of
// openMessages and its sender no longer appears in any inbox.
const created = { seq: 1, at: "t1", actor: "member-3", outcome: "applied", payload: { message: { ...confirm1, deliveries: {} } } };
const closedEvent = {
  seq: 2, at: "t2", actor: "parent", outcome: "applied",
  payload: { transition: { id: "C1", state: "resolved", text: "Closed by the scheduler: a response at the validated answer revision needs no repair worker." }, reason: "answer-confirmed" },
};
const projected = projectCollaboration([created, closedEvent]);
assert.equal(projected.messages.find((m) => m.id === "C1")?.state, "resolved", "the close event resolves the thread");
assert.ok(!openMessages(projected).some((m) => m.id === "C1"), "the resolved confirmation drops out of the open inbox");

console.log("PASS: horde-repair-bookkeeping-test");
