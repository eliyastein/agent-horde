// #128: a fixture suite exercising the runnable-artifact acceptance gate end to end.
// Positive: a runnable artifact with an independent tested/reproduced review is accepted,
//   and a runnable that depends on an accepted runnable is accepted.
// Negative: missing independent reproduction (owner-only review, or a non-owner sourced review
//   that would accept a document but not a runnable), a re-hashed dependency (the pin no longer
//   matches the dependency's current revision), a disputed dependency (a blocking challenge),
//   and a superseded dependency (the pinned finding was superseded by another).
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
const findings = await jiti.import("../src/ledger/findings.ts");
const protocol = await jiti.import("../src/tool/collaboration-actions.ts");
const report = await jiti.import("../src/collaboration-report.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-runnable-accept-"));
const hordeDir = files.initHordeDir(cwd);
let call = 0;
const command = async (runId, actor, params) =>
  JSON.parse((await protocol.runCollaborationAction({ hordeDir, runId, actor, attempt: "a1", requestId: `call-${++call}` }, params)).text);

const makeRun = async (runId) => {
  const runDir = path.join(hordeDir, "runs", runId);
  fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 4\n");
  await board.appendRunHeading(hordeDir, runId, `runnable acceptance fixture ${runId}`);
  return runDir;
};
const runnable = { artifactKind: "runnable", criteria: "runs clean and reproduces the result" };
const publish = async (runId, runDir, name, { body = "script and expected output", dependsOn } = {}) => {
  fs.writeFileSync(path.join(runDir, `artifacts/${name}.sh`), `#!/bin/sh\n# ${name}\n${body}\n`);
  return (await command(runId, "member-1", { action: "artifact", artifactPath: `artifacts/${name}.sh`, ...runnable, ...(dependsOn ? { dependsOn } : {}) })).artifact;
};
const republish = async (runId, runDir, name, earlier, body) => {
  fs.writeFileSync(path.join(runDir, `artifacts/${name}.sh`), `#!/bin/sh\n# ${name}\n${body}\n`);
  return (await command(runId, "member-1", { action: "artifact", target: earlier.id, revision: earlier.hash, artifactPath: `artifacts/${name}.sh`, text: "corrected the base; behaviour changed", ...runnable })).artifact;
};
const review = async (runId, actor, target, revision, support) =>
  (await command(runId, actor, { action: "review", target, revision, support, checked: "ran the script and compared output", verdict: "supports", unchecked: "", evidenceText: "reproduced locally", text: "review" })).review;
const dispute = async (runId, actor, target, revision) =>
  (await command(runId, actor, { action: "message", kind: "challenge", target, revision, to: "member-1", text: "cannot reproduce; the result does not hold", blocking: true })).message;
const accepted = (runId) => report.loadCollaborationReport(hordeDir, runId).acceptedRunnableArtifacts;
const issuesFor = (runId) => report.loadCollaborationReport(hordeDir, runId).issues;
let concernN = 0;
const fileFinding = async (runId, author, text) =>
  (await findings.addFinding(hordeDir, runId, author, text, { concern: `fixture-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true })).finding;

// ---- positive: an independent tested/reproduced review accepts a runnable ----------------------
{
  const runId = "20261201-230001";
  const runDir = await makeRun(runId);
  const art = await publish(runId, runDir, "repro");
  assert.deepEqual(accepted(runId), [], "no review yet: not accepted");

  // The owner cannot review their own artifact: acceptance needs another member.
  await assert.rejects(review(runId, "member-1", art.id, art.hash, "reproduced"), /independent review needs another member/);
  assert.deepEqual(accepted(runId), [], "a rejected self-review leaves it unaccepted");

  await review(runId, "member-2", art.id, art.hash, "reproduced");
  assert.deepEqual(accepted(runId), [art.id], "an independent reproduced review accepts");
}

// ---- positive: a runnable depending on an accepted runnable is accepted -------------------------
{
  const runId = "20261201-230002";
  const runDir = await makeRun(runId);
  const base = await publish(runId, runDir, "base");
  await review(runId, "member-2", base.id, base.hash, "tested");
  const dependent = await publish(runId, runDir, "pipeline", { dependsOn: [base.id] });
  await review(runId, "member-3", dependent.id, dependent.hash, "reproduced");
  assert.deepEqual(accepted(runId).sort(), [base.id, dependent.id].sort(), "both the base and its dependent are accepted");
}

// ---- negative: missing independent reproduction -------------------------------------------------
{
  const runId = "20261201-230003";
  const runDir = await makeRun(runId);
  const art = await publish(runId, runDir, "unreproduced");
  // sourced would accept a document, but a runnable needs tested/reproduced.
  await review(runId, "member-2", art.id, art.hash, "sourced");
  assert.deepEqual(accepted(runId), [], "a sourced-only review does not accept a runnable");
  assert.ok(
    issuesFor(runId).some((i) => i.startsWith(`${art.id}@${art.hash}`) && i.includes("needs a full independent tested/reproduced review")),
    "the acceptance issue names the missing reproduction",
  );
}

// ---- negative: a re-hashed dependency drops the dependent's acceptance --------------------------
{
  const runId = "20261201-230004";
  const runDir = await makeRun(runId);
  const base = await publish(runId, runDir, "base", { body: "the original base" });
  await review(runId, "member-2", base.id, base.hash, "reproduced");
  const dependent = await publish(runId, runDir, "pipeline", { dependsOn: [base.id] });
  await review(runId, "member-3", dependent.id, dependent.hash, "reproduced");
  assert.ok(accepted(runId).includes(dependent.id), "accepted while the pin matches");

  await republish(runId, runDir, "base", base, "the base, corrected");
  assert.ok(!accepted(runId).includes(dependent.id), "a re-hashed dependency drops acceptance");
  assert.ok(
    issuesFor(runId).some((i) => i.startsWith(`${dependent.id}@${dependent.hash}`) && i.includes(`dependency ${base.id} changed`)),
    "the issue names the changed dependency",
  );
}

// ---- negative: a disputed dependency drops the dependent's acceptance ---------------------------
{
  const runId = "20261201-230005";
  const runDir = await makeRun(runId);
  const base = await publish(runId, runDir, "base");
  await review(runId, "member-2", base.id, base.hash, "reproduced");
  const dependent = await publish(runId, runDir, "pipeline", { dependsOn: [base.id] });
  await review(runId, "member-3", dependent.id, dependent.hash, "reproduced");
  assert.ok(accepted(runId).includes(dependent.id), "accepted before the dispute");

  await dispute(runId, "member-4", base.id, base.hash);
  assert.ok(!accepted(runId).includes(dependent.id), "a disputed dependency drops acceptance");
  assert.ok(
    issuesFor(runId).some((i) => i.startsWith(`${dependent.id}@${dependent.hash}`) && i.includes(`dependency ${base.id} has open blocking Q`)),
    "the issue names the disputed dependency",
  );
}

// ---- negative: a superseded dependency drops the dependent's acceptance -------------------------
{
  const runId = "20261201-230006";
  const runDir = await makeRun(runId);
  const original = await fileFinding(runId, "member-2", "The cache key omits the tenant id\nread from the source");
  const dependent = await publish(runId, runDir, "pipeline", { dependsOn: [`F${original.id}`] });
  await review(runId, "member-3", dependent.id, dependent.hash, "reproduced");
  assert.ok(accepted(runId).includes(dependent.id), "accepted while the pinned finding stands");

  await findings.addFinding(hordeDir, runId, "member-2", "The cache key omits both the tenant id and the region\nread from the source", { supersedes: original.id });
  assert.ok(!accepted(runId).includes(dependent.id), "a superseded dependency drops acceptance");
  assert.ok(
    issuesFor(runId).some((i) => i.startsWith(`${dependent.id}@${dependent.hash}`) && i.includes(`dependency F${original.id} superseded`)),
    "the issue names the superseded dependency",
  );
}

console.log("PASS: horde-runnable-acceptance-fixtures-test");
