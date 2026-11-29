// #90: the repair scheduler holds back one floor for a queued answer re-validation, so a
// lower-priority repair cannot exhaust the budget before the critical path's last reattestation.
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
const { isRevalidation, reserveRevalidationFloors, repairAllowance } = await jiti.import("../src/run/repair.ts");

const msg = (target, over = {}) => ({ id: "m", sender: "member-2", to: "member-1", kind: "review-request", target, state: "delivered", ...over });
const reval = [msg("answer")];
const review = [msg("A1")];
const admin = [msg("note", { kind: "note" })];

// isRevalidation keys on an answer-target thread.
assert.equal(isRevalidation(reval), true);
assert.equal(isRevalidation(review), false);
assert.equal(isRevalidation(admin), false);

// A floor is reserved only while a re-validation is still queued behind the attempt about to run.
assert.equal(reserveRevalidationFloors(review, [review, reval]), 1, "reserve while reval waits behind a review");
assert.equal(reserveRevalidationFloors(reval, [reval, review]), 0, "nothing reserved when reval is next");
assert.equal(reserveRevalidationFloors(review, [review, admin]), 0, "nothing reserved when no reval is queued");

// The reservation is what keeps the last reattestation fundable: with a budget of two floors and
// two attempts queued (a review then the reval), funding the review from the full budget would
// leave the reval below the floor; holding back one floor keeps it fundable.
const floor = 40_000;
const budget = 2 * floor;
// Without reservation the review could take all but a sliver, starving the reval.
const spentNoReserve = budget - Math.floor(floor / 2);
assert.equal(repairAllowance(0, budget - spentNoReserve, floor), undefined, "reval unfundable once the review overspends");
// With one floor reserved for the reval, the review is sized from (budget - floor); the reserved
// floor still pays for the reval.
assert.equal(repairAllowance(floor, budget - floor, floor), floor, "reserved floor funds the reval");

console.log("PASS: horde-repair-reserve-test");
