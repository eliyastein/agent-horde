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
const { isRevalidation, reserveRevalidationFloors, repairAllowance, repairTarget, repairDemand, revalidationUnits } = await jiti.import("../src/run/repair.ts");

const msg = (target, over = {}) => ({ id: "m", sender: "member-2", to: "member-1", kind: "review-request", target, state: "delivered", ...over });
const reval = [msg("answer")];
const review = [msg("A1")];
const admin = [msg("note", { kind: "note" })];
// A re-validation plus its immediate reattest: two obligation units, not one.
const revalPlusReattest = [msg("answer"), msg("A1", { blocking: true })];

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

// #120: the reservation and the attempt's allowance are sized by the re-validation's obligation
// (its demand units), not a flat single floor, so a critical path that must read an artifact and
// write one reattest is not starved by a residual share.
assert.equal(repairDemand(revalPlusReattest), 2, "an answer thread plus its blocking reattest demands two units");
assert.equal(reserveRevalidationFloors(review, [review, revalPlusReattest]), 2, "reserve the re-validation's obligation size, not one floor");
// The critical path is sized by its obligation, capped by what remains; a dilute residual share is raised to it.
assert.equal(repairTarget(revalPlusReattest, floor / 4, 10 * floor, floor, 2), 2 * floor, "the re-validation gets its two-floor obligation, not the residual share");
assert.equal(repairTarget(revalPlusReattest, floor / 4, floor + 1000, floor, 2), floor + 1000, "the obligation target is capped by what remains");
assert.equal(repairTarget(revalPlusReattest, 3 * floor, 10 * floor, floor, 2), 3 * floor, "a share already above the obligation is kept");
// A non-critical attempt keeps its plain share.
assert.equal(repairTarget(review, floor / 4, 10 * floor, floor, 1), floor / 4, "an administrative attempt is not obligation-sized");

// #173: only the answer thread and one review/reattest it leads to are the critical path. The rest
// of a re-validator's queue is ordinary work, so a long queue neither reserves nor claims a floor
// per thread ahead of other members' blockers.
const longReval = [msg("answer"), ...[1, 2, 3, 4].map((n) => msg(`A${n}`, { blocking: true }))];
assert.equal(repairDemand(longReval), 5, "the queue still demands five units of ordinary share");
assert.equal(revalidationUnits(longReval), 2, "its critical path is the answer plus one reattest");
assert.equal(revalidationUnits(reval), 1, "a lone answer thread is one unit");
assert.equal(reserveRevalidationFloors(review, [review, longReval]), 2, "the reserve does not grow with the re-validator's queue");
assert.equal(repairTarget(longReval, floor / 4, 10 * floor, floor, 5), 2 * floor, "the raised target is the critical path, not floor x queue");
assert.equal(repairTarget(longReval, 3 * floor, 10 * floor, floor, 5), 3 * floor, "a proportional share above it is kept");

console.log("PASS: horde-repair-reserve-test");
