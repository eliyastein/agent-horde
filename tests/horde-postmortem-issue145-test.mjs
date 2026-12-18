// Regression for issue #145: a false dead-end fact can be withdrawn by a correction that supersedes
// it. The superseding fact bypasses dedup (so it is not accreted into the one it replaces), the old
// fact stops reading as current ground, and an answer that quotes the superseded fact is refused.
// A fact can also be retracted outright, with no replacement, when there is nothing to supersede it
// with; the retracted fact stops reading as current ground the same way.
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
const facts = await jiti.import("../src/ledger/facts.ts");
const actions = await jiti.import("../src/tool/actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue145-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261208-100000";
const runDir = path.join(hordeDir, "runs", runId);
fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 2\n");
await board.appendRunHeading(hordeDir, runId, "issue 145 fixture");
const act = (member, params) => actions.runHordeAction(hordeDir, member, params, runId, { attempt: "a1", requestId: `r-${Math.random()}` });

// member-1 files a false dead end; member-2 corrects it with a superseding fact.
const bad = (await act("member-1", { action: "fact", text: "The archive host api.vendor.test is not publicly retrievable" })).id;
const good = await act("member-2", { action: "fact", text: "The archive host api.vendor.test is retrievable over HTTPS on a second transport", supersedes: bad });

assert.match(good.text, new RegExp(`superseding T${bad}`), `supersede receipt: ${good.text}`);
assert.notEqual(good.id, bad, "the correction is a new fact, not an accretion onto the false one");

const all = facts.listFacts(hordeDir);
const oldFact = all.find((f) => f.id === bad);
const newFact = all.find((f) => f.id === good.id);
assert.equal(oldFact.supersededBy, good.id, "the false fact is marked superseded");
assert.equal(newFact.supersedes, bad, "the correction records what it supersedes");
assert.deepEqual(facts.supersededFactCitations(hordeDir, `per T${bad} the host is dead`), [`T${bad} (now T${good.id})`], "citing the superseded fact is flagged");

// The facts listing marks the superseded fact as no longer current ground.
const listing = (await act("member-1", { action: "facts" })).text;
assert.match(listing, new RegExp(`T${bad}.*\\[superseded by T${good.id}; not current ground\\]`), `facts listing marks it:\n${listing}`);

// A solve that quotes the superseded fact is refused.
await assert.rejects(
  act("member-1", { action: "solved", text: `The host is dead per T${bad}` }),
  new RegExp(`quotes superseded T${bad} \\(now T${good.id}\\)`),
);

// Superseding a fact that is already superseded is refused.
await assert.rejects(
  act("member-1", { action: "fact", text: "a third wording of the same retrievability correction", supersedes: bad }),
  new RegExp(`T${bad} is already superseded by T${good.id}`),
);

// Retract withdraws a fact outright, with no replacement.
const dead = (await act("member-1", { action: "fact", text: "No public record exists for incident 4471 (single lookup)" })).id;
const retract = await act("member-2", { action: "fact", retracts: dead });
assert.match(retract.text, new RegExp(`Retracted fact T${dead}`), `retract receipt: ${retract.text}`);
assert.equal(retract.id, dead, "retract reports the withdrawn fact's id");

const retracted = facts.listFacts(hordeDir).find((f) => f.id === dead);
assert.equal(retracted.retractedBy, "member-2", "the fact records who retracted it");
assert.deepEqual(
  facts.retractedFactCitations(hordeDir, `nothing found per T${dead}`),
  [`T${dead} (retracted by member-2)`],
  "citing the retracted fact is flagged",
);

const afterRetract = (await act("member-1", { action: "facts" })).text;
assert.match(afterRetract, new RegExp(`T${dead}.*\\[retracted by member-2; not current ground\\]`), `facts listing marks it:\n${afterRetract}`);

await assert.rejects(
  act("member-1", { action: "solved", text: `No record exists per T${dead}` }),
  new RegExp(`quotes retracted T${dead} \\(retracted by member-2\\)`),
);

// A fact cannot be retracted twice, superseded after retraction, nor retracted after being superseded.
await assert.rejects(act("member-1", { action: "fact", retracts: dead }), new RegExp(`T${dead} is already retracted by member-2`));
await assert.rejects(
  act("member-1", { action: "fact", text: "a replacement for the withdrawn record", supersedes: dead }),
  new RegExp(`T${dead} was retracted by member-2`),
);
await assert.rejects(act("member-1", { action: "fact", retracts: bad }), new RegExp(`T${bad} is superseded by T${good.id}`));
await assert.rejects(act("member-1", { action: "fact", retracts: 999 }), /fact T999 does not exist/);

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 145 fact supersede and retract withdraw a false dead end");
