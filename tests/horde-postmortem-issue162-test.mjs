// #162: a reviewer's correction on an artifact opens a request on that artifact only, and the
// finding the artifact quotes kept the wrong detail. The reviewer's receipt now names the findings
// the artifact depends on, so the same correction can be put to the finding's owner.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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
const files = await jiti.import("../src/ledger/files.ts");
const board = await jiti.import("../src/ledger/board.ts");
const findings = await jiti.import("../src/ledger/findings.ts");
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue162-"));
try {
  const hordeDir = files.initHordeDir(cwd);
  const runId = "20261225-140000";
  const runDir = path.join(hordeDir, "runs", runId);
  fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 3\n");
  await board.appendRunHeading(hordeDir, runId, "issue 162 fixture");

  let call = 0;
  const command = async (actor, params) =>
    JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);
  const publish = async (actor, name, body, extra = {}) => {
    fs.writeFileSync(path.join(runDir, "artifacts", name), body);
    return (await command(actor, { action: "artifact", artifactPath: `artifacts/${name}`, artifactKind: "document", criteria: "every step cites its finding", ...extra })).artifact;
  };
  const file = async (author, text, concern) =>
    (await findings.addFinding(hordeDir, runId, author, text, { support: "sourced", concern, concernDef: `${concern} definition`, concernNew: true })).finding;
  const reviewOf = (artifact, extra = {}) => ({
    action: "review", target: artifact.id, revision: artifact.hash, verdict: "supports", support: "sourced",
    checked: "each step against the specification", unchecked: "", evidenceText: "steps read", text: "holds", ...extra,
  });

  const policy = await file("member-1", "The permissions policy check runs at step 3 of the algorithm\nper the specification text", "policy-step");
  const sandbox = await file("member-1", "Sandbox flags are parsed before the policy container is created\nper the specification text", "sandbox-order");
  const none = await publish("member-1", "glossary.md", "terms used in the walkthrough\n");
  // The walkthrough also depends on another artifact, which is not a finding to amend.
  const two = await publish("member-1", "walkthrough.md", "step 3: permissions policy\n", { dependsOn: [`F${policy.id}`, none.id, `F${sandbox.id}`] });
  const one = await publish("member-1", "summary.md", "the policy check is step 3\n", { dependsOn: [`F${policy.id}`] });

  // ---- A: a correction on an artifact with two cited findings names both -------------------------
  const corrected = await command("member-2", reviewOf(two, { correction: "the permissions policy check is step 4, not step 3" }));
  assert.equal(corrected.message.target, two.id, "the blocking request is on the artifact, as before");
  assert.equal(corrected.message.to, "member-1");
  assert.equal(
    corrected.note,
    `${corrected.review.id}: your correction opens a request to member-1 on ${two.id} only. ${two.id} depends on F${policy.id}, F${sandbox.id}: ` +
      "if one of them states the detail you corrected, review that finding with the same correction so its owner amends it too.",
  );

  // ---- B: one cited finding, singular wording -----------------------------------------------------
  const single = await command("member-2", reviewOf(one, { correction: "step 4, not step 3" }));
  assert.match(single.note, new RegExp(`${one.id} depends on F${policy.id}: if it states the detail you corrected, review that finding`));

  // ---- C: no note without a correction, without cited findings, or on a finding ------------------
  assert.equal((await command("member-3", reviewOf(two))).note, undefined, "a review without a correction says nothing");
  const bare = await command("member-2", reviewOf(none, { correction: "the second term is misspelled" }));
  assert.equal(bare.note, undefined, "an artifact that cites no finding has nothing to point at");
  assert.equal(bare.message.blocking, true, "its correction still opens the request");
  const onFinding = await command("member-2", {
    ...reviewOf(two), target: `F${policy.id}`, revision: findings.findingRevision(policy), correction: "step 4, not step 3",
  });
  assert.equal(onFinding.note, undefined, "a correction on the finding itself already reaches its owner");
  assert.equal(onFinding.message.target, `F${policy.id}`);

  // ---- D: it joins the out-of-claim note when both apply ------------------------------------------
  const summary = await publish("member-3", "digest.md", "digest of the policy step\n", { dependsOn: [`F${policy.id}`] });
  const both = await command("member-2", reviewOf(summary, { unchecked: "browser behaviour; out-of-claim for this review", correction: "step 4, not step 3" }));
  const lines = both.note.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /your unchecked text says it lies outside the claim or criteria/);
  assert.match(lines[1], new RegExp(`your correction opens a request to member-3 on ${summary.id} only`));

  // ---- E: a long dependency list is cut to its first eight ids and a count (#232) ----------------
  const many = [];
  for (let i = 0; i < 10; i++) many.push(await file("member-1", `Roster row ${i} holds the role\nper the registry entry`, `roster-row-${i}`));
  const ids = many.map((f) => `F${f.id}`);
  const roster = await publish("member-1", "roster.md", "ten roster rows\n", { dependsOn: ids });
  const long = await command("member-2", reviewOf(roster, { correction: "row 3 names the wrong role" }));
  assert.ok(long.note.includes(`${roster.id} depends on 10 findings (${ids.slice(0, 8).join(", ")} and 2 more): if one of them states`), long.note);
  assert.ok(!long.note.includes(ids[8]), "the ninth id is counted, not named");
  const eight = await publish("member-1", "roster-short.md", "eight roster rows\n", { dependsOn: ids.slice(0, 8) });
  const exact = await command("member-2", reviewOf(eight, { correction: "row 3 names the wrong role" }));
  assert.ok(exact.note.includes(`${eight.id} depends on ${ids.slice(0, 8).join(", ")}: if one of them states`), exact.note);
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
console.log("PASS: horde-postmortem-issue162-test");
