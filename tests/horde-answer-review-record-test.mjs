// #208 follow-up: an answer said "independently reproduced all 12 findings" over 9 reproduced and 3
// tested reviews, and a confirmation called 11 limited reviews full support. The receipt of a
// proposal and of its validation now states what the reviews of the cited findings record.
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
const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
const { appendRunHeading } = await jiti.import("../src/ledger/board.ts");
const findings = await jiti.import("../src/ledger/findings.ts");
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
const actions = await jiti.import("../src/tool/actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-answer-review-record-"));
const hordeDir = initHordeDir(cwd);
const runId = "20261228-100000";
fs.mkdirSync(path.join(hordeDir, "runs", runId), { recursive: true });
fs.writeFileSync(path.join(hordeDir, "runs", runId, "TASK.md"), "Members: 4\n");
await appendRunHeading(hordeDir, runId, "answer review record fixture");

let call = 0;
const add = async (n, title) => (await findings.addFinding(hordeDir, runId, "member-1", title, { concern: `surface-${n}`, concernDef: `separate component ${n}`, concernNew: true })).finding;
const review = (actor, finding, support, unchecked, verdict = "supports") => runCollaborationAction({ hordeDir, runId, actor }, {
  action: "review", target: `F${finding.id}`, revision: findings.findingRevision(finding),
  checked: "the stated claim", unchecked, verdict, support, evidenceText: `fixture result ${++call}`, text: "bounded check",
});
const act = (actor, params) => actions.runHordeAction(hordeDir, actor, params, runId, { attempt: "a1", requestId: `act-${++call}` });
const record = (answer) => actions.citedReviewRecord(hordeDir, runId, answer);

const reproduced = await add(1, "Handler A returns the raw record at src/a.ts");
const tested = await add(2, "Handler B skips the length check at src/b.ts");
const limited = await add(3, "Handler C leaks the header at src/c.ts");
const unreviewed = await add(4, "Handler D accepts a negative page at src/d.ts");
await review("member-4", reproduced, "reproduced", "");
await review("member-4", tested, "tested", "none");
await review("member-4", limited, "tested", "the retry path named in the claim was not exercised");

// Every cited finding reproduced in full: nothing to say.
assert.equal(record(`Done: F${reproduced.id} covers it`), undefined);
assert.equal(record("No finding is cited here"), undefined);

// A weaker method alone is stated, with every finding still full scope.
assert.match(record(`F${reproduced.id} and F${tested.id}`), /^Note: the reviews of the 2 cited findings record, by strongest method, 1 reproduced, 1 tested; 2 have a full-scope review\. /);

// Limited and unreviewed findings are named.
const all = record(`F${reproduced.id}, F${tested.id}, F${limited.id}, F${unreviewed.id}`);
assert.match(all, /record, by strongest method, 1 reproduced, 2 tested; 2 have a full-scope review, /);
assert.match(all, new RegExp(`1 reviewed with unchecked scope \\(F${limited.id}\\); 1 not reviewed \\(F${unreviewed.id}\\)\\. `));
assert.match(all, /a check they mention is filed as evidence first \(attach or review\)\.$/);

// A member's later review replaces its earlier one, and a second reviewer's stronger method counts.
await review("member-4", limited, "tested", "");
await review("member-3", tested, "reproduced", "");
assert.equal(record(`F${reproduced.id} and F${tested.id}`), undefined, "a reproduction by any reviewer is the finding's strongest method");
assert.match(record(`F${limited.id}`), /^Note: the reviews of the 1 cited finding record, by strongest method, 1 tested; 1 has a full-scope review\. /);

// A refuting review is not a method, and the finding is named as refuted.
await review("member-2", unreviewed, "tested", "", "refutes");
assert.match(record(`F${unreviewed.id}`), new RegExp(`by strongest method, no supporting review; 0 have a full-scope review, 1 refuted by a review \\(F${unreviewed.id}\\)`));

// More than eight findings short of full scope are counted, not all named.
const many = [];
for (let n = 10; n < 20; n++) many.push(await add(n, `Handler ${n} has its own distinct defect at src/h${n}.ts`));
const long = record(many.map((f) => `F${f.id}`).join(", "));
assert.match(long, new RegExp(`10 not reviewed \\(${many.slice(0, 8).map((f) => `F${f.id}`).join(", ")} and 2 more\\)`));

// The proposer and the validator both get the note on their receipts.
const answer = `The audit found two defects: F${tested.id} and F${limited.id}.`;
const proposed = await act("member-1", { action: "solved", text: answer });
assert.match(proposed.text, /^Proposed SOLVED: /);
assert.match(proposed.text, /\nNote: the reviews of the 2 cited findings record, by strongest method, 1 reproduced, 1 tested; 2 have a full-scope review\./);
const confirmed = await act("member-2", { action: "confirm-solved", text: "both findings hold" });
assert.match(confirmed.text, /\nNote: the reviews of the 2 cited findings record, by strongest method, 1 reproduced, 1 tested/);

console.log(`PASS: answer review record (${cwd})`);
