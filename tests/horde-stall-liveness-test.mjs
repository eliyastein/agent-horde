// Regression for issue #159: a member's liveness is a ledger write OR a streamed session event, so
// a member probing through the shell (no ledger write, but active tool calls) is not reset as
// stalled; only a member with neither signal for the stall window is.
import assert from "node:assert/strict";
import { createJiti, DEPS, PI } from "./harness.mjs";

const jiti = createJiti(import.meta.url, { fsCache: false, alias: {
  "@earendil-works/pi-coding-agent": PI,
  "@earendil-works/pi-ai": `${DEPS}/@earendil-works/pi-ai`,
  "@earendil-works/pi-tui": `${DEPS}/@earendil-works/pi-tui`,
  typebox: `${DEPS}/typebox/build/index.mjs`,
} });
const { memberLiveness } = await jiti.import("../src/run/supervise.ts");

const now = 100_000;
const STALL = 4_000;
const stalled = (heartbeat, lastActivityAt, startedAt) => now - memberLiveness(heartbeat, lastActivityAt, startedAt) > STALL;

// Neither a ledger write nor a streamed event for longer than the window: genuinely hung.
assert.equal(stalled(undefined, undefined, now - 5_000), true, "no heartbeat and no activity since start is stalled");
assert.equal(stalled(now - 5_000, now - 5_000, now - 9_000), true, "a stale heartbeat and stale activity is stalled");

// Recent activity keeps a member alive even with no ledger write (the shell-probe case).
assert.equal(stalled(undefined, now - 1_000, now - 9_000), false, "recent session activity is liveness without a ledger write");
// A recent ledger write keeps a member alive even if event streaming paused.
assert.equal(stalled(now - 1_000, now - 9_000, now - 9_000), false, "a recent ledger write is liveness");
// A member that just started is not immediately stalled.
assert.equal(stalled(undefined, undefined, now - 1_000), false, "a fresh member is not stalled");
// Activity is the later of the two signals, not their minimum.
assert.equal(memberLiveness(now - 9_000, now - 1_000, now - 9_000), now - 1_000, "liveness takes the most recent signal");

console.log("PASS: issue 159 member liveness counts ledger writes and session activity");
