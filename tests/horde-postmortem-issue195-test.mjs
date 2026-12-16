// Regression for issue #195: a post-mortem in a swarm horde that cites a finding, fact or resource
// carried from the project corpus (the .horde the swarm builds on) is not flagged "cites unknown".
// postmortemConsistencyNotes unions the run's own ledgers with the project corpus before checking a
// citation; a genuinely absent id is still flagged, and a plain run (corpus == own dir) is a no-op.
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
const facts = await jiti.import("../src/ledger/facts.ts");
const actions = await jiti.import("../src/tool/actions.ts");
const finalize = await jiti.import("../src/run/finalize.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue195-"));
// The project corpus is the project's own .horde; the swarm horde lives under swarms/<id>/h1.
const corpusDir = files.initHordeDir(cwd);
const hordeDir = files.initHordeDir(path.join(corpusDir, "swarms", "20261216-010000", "h1"));

const meta = { support: "sourced", concern: "c", concernDef: "root cause and entry point" };
const seedRun = async (dir, runId) => {
  fs.mkdirSync(path.join(dir, "runs", runId, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", runId, "TASK.md"), "Members: 2\n");
  await board.appendRunHeading(dir, runId, `run ${runId}`);
};

// The horde owns F1/T1/R1; the corpus additionally owns F2/T2/R2 (carried, absent from the horde).
await seedRun(hordeDir, "20261216-010000-h1");
await findings.addFinding(hordeDir, "20261216-010000-h1", "member-1", "own finding", meta);
await facts.addFact(hordeDir, "member-1", "own fact");
await actions.runHordeAction(hordeDir, "member-1", { action: "resource", name: "own lab", note: "built at artifacts/x" }, "20261216-010000-h1", { attempt: "a1", requestId: "r1" });

await seedRun(corpusDir, "20261214-120000");
await findings.addFinding(corpusDir, "20261214-120000", "member-1", "corpus finding one", meta);
const carriedF = (await findings.addFinding(corpusDir, "20261214-120000", "member-1", "corpus finding two", meta)).finding.id;
await facts.addFact(corpusDir, "member-1", "corpus fact one");
const carriedT = (await facts.addFact(corpusDir, "member-1", "corpus fact two")).fact.id;
await actions.runHordeAction(corpusDir, "member-1", { action: "resource", name: "corpus lab one", note: "n" }, "20261214-120000", { attempt: "a0", requestId: "r0" });
const carriedR = (await actions.runHordeAction(corpusDir, "member-1", { action: "resource", name: "corpus lab two", note: "n" }, "20261214-120000", { attempt: "a0b", requestId: "r0b" })).id;
assert.ok(carriedF > 1 && carriedT > 1 && carriedR > 1, "carried ids must differ from the horde's own id 1");

const run = { hordeDir };
const ownFacts = facts.listFacts(hordeDir);
const text =
  `Repro on F1 and carried F${carriedF}; F999 does not exist. ` +
  `Grounds: T1 and carried T${carriedT}; T999 is gone. ` +
  `Resources R1 and carried R${carriedR}; R999 was never claimed.`;

// With the corpus consulted, only the genuinely absent ids are flagged.
const notes = finalize.postmortemConsistencyNotes(text, run, ownFacts, corpusDir);
const joined = notes.join(" | ");
for (const known of [`F1`, `F${carriedF}`, `T1`, `T${carriedT}`, `R1`, `R${carriedR}`]) {
  assert.ok(!notes.some((n) => n.includes(`${known}`)), `${known} must not be flagged: ${joined}`);
}
assert.ok(notes.some((n) => n.includes("unknown finding F999")), `F999 still flagged: ${joined}`);
assert.ok(notes.some((n) => n.includes("unknown fact T999")), `T999 still flagged: ${joined}`);
assert.ok(notes.some((n) => n.includes("unknown resource R999")), `R999 still flagged: ${joined}`);

// Without the corpus (a plain run passes its own dir), the carried ids are flagged as unknown.
const ownOnly = finalize.postmortemConsistencyNotes(text, run, ownFacts, hordeDir);
assert.ok(ownOnly.some((n) => n.includes(`unknown finding F${carriedF}`)), "carried finding flagged when no corpus");
assert.ok(ownOnly.some((n) => n.includes(`unknown fact T${carriedT}`)), "carried fact flagged when no corpus");
assert.ok(ownOnly.some((n) => n.includes(`unknown resource R${carriedR}`)), "carried resource flagged when no corpus");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 195 carried-corpus post-mortem citation is not flagged unknown");
