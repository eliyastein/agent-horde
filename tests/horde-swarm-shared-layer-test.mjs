// #146: a swarm horde dealt fewer plan layers than it has members works them as one shared
// workstream. No member is told it alone owns "workstream 1" while the horde note numbers the
// workstream by horde, and the members without a layer are not all turned into verifiers.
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
const { assignRoles, defaultRoles, planMarkdown, sharesLayers } = await jiti.import("../src/run/setup.ts");
const { VERIFIER_ROLE } = await jiti.import("../src/prompt.ts");
const { sliceNote } = await jiti.import("../src/member.ts");

// Only a swarm horde with fewer layers than members shares them.
assert.equal(sharesLayers(4, ["recon"], 3), true, "one layer across three members of a swarm horde is shared");
assert.equal(sharesLayers(2, ["a", "b"], 2), false, "a layer per member is a real partition");
assert.equal(sharesLayers(2, ["a", "b", "c"], 2), false, "more layers than members is a real partition");
assert.equal(sharesLayers(1, ["a"], 3), false, "a plain plan run keeps its owner assignment");
assert.equal(sharesLayers(4, undefined, 3), false, "a planner-sliced horde has no plan layers");
assert.equal(sharesLayers(4, [], 3), false);

// The contradiction the shared path avoids: the per-layer roles number the workstream from 1 and
// make every other member a verifier.
const owned = assignRoles(["recon"], 3);
assert.match(owned[0], /^You own workstream 1 "recon"/);
assert.deepEqual(owned.slice(1), [VERIFIER_ROLE, VERIFIER_ROLE]);

// Shared: the default roles apply, so no member carries an ownership clause and at most the last
// member verifies.
const shared = defaultRoles(3, false);
assert.deepEqual(shared, ["", "", VERIFIER_ROLE]);
assert.ok(shared.every((role) => !/You own workstream/.test(role)), "no member is told it owns a numbered workstream");
assert.deepEqual(defaultRoles(2, false), ["", ""], "a two-member horde has no verifier");
assert.deepEqual(defaultRoles(3, true), ["", "", ""], "--no-verifier still applies");

// The horde-level note is then the only statement of the workstream, numbered by horde.
const note = sliceNote({ slice: "recon", horde: 4, hordes: 4 });
assert.match(note, /Your horde owns workstream 4: "recon"/);

// PLAN.md says the layers are shared instead of naming a single owner.
const plan = planMarkdown("r-h4", ["recon"], 3, true);
assert.match(plan, /^1 workstream\(s\) shared by all 3 members; split the work through ideas\.$/m);
assert.match(plan, /^- layer 1 \(shared by all members\): recon$/m);
assert.doesNotMatch(plan, /owner member-/);
const partitioned = planMarkdown("r", ["a", "b"], 2);
assert.match(partitioned, /^2 workstreams across 2 members\.$/m);
assert.match(partitioned, /^- layer 1 \(owner member-1\): a\n- layer 2 \(owner member-2\): b$/m);

console.log("PASS: horde-swarm-shared-layer-test");
