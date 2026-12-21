// #193: a finding that cites an R# no registry defines is recorded, and its receipt names the id.
// A resource this horde or the project corpus defines draws no note; an id only a sibling horde
// defines is noted, with the reminder to cite a sibling resource by path.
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
const ideas = await jiti.import("../src/ledger/ideas.ts");
const resources = await jiti.import("../src/ledger/resources.ts");
const actions = await jiti.import("../src/tool/actions.ts");
const citations = await jiti.import("../src/citations.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue193-"));
let call = 0;
let concernN = 0;
const NOTE = /Note: (R\d+(?:, R\d+)*) (?:is|are) not a registered resource\. Check the id with 'horde resources'/;

/** A horde directory with one run and one claimed idea for member-1. */
const makeHorde = async (hordeDir, runId) => {
  fs.mkdirSync(path.join(hordeDir, "runs", runId, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(hordeDir, "runs", runId, "TASK.md"), "Members: 2\n");
  await board.appendRunHeading(hordeDir, runId, "issue 193 fixture");
  const idea = (await ideas.addIdea(hordeDir, "member-1", `probe ${runId}`)).idea;
  const act = (params, siblings) => actions.runHordeAction(hordeDir, "member-1", params, runId, { attempt: "a1", requestId: `act-${++call}`, siblings });
  await act({ action: "claim", id: idea.id });
  const finding = (text, siblings) =>
    act({ action: "finding", idea: idea.id, concern: `concern-${++concernN}`, concernDef: `component ${concernN}`, concernNew: true, support: "tested", text }, siblings);
  return { act, finding };
};

// ---- A. plain run -------------------------------------------------------------------------------
{
  const hordeDir = files.initHordeDir(cwd);
  assert.equal(citations.projectCorpusDir(hordeDir), undefined, "a plain run has no separate project corpus");
  const { act, finding } = await makeHorde(hordeDir, "20261101-120000");
  const owned = (await resources.claimResource(hordeDir, "member-1", { name: "probe rig", note: "the shared probe rig" })).resource;

  const dangling = await finding("Header is echoed unescaped\nmeasured with the rig (R97)");
  assert.ok(dangling.id, "the finding is still recorded");
  assert.equal(NOTE.exec(dangling.text)?.[1], "R97", dangling.text);
  assert.doesNotMatch(dangling.text, /sibling horde/, "a plain run's note says nothing about siblings");

  const fine = await finding(`Cookie lacks the secure flag\nmeasured with the rig (R${owned.id})`);
  assert.doesNotMatch(fine.text, NOTE, "a registered resource draws no note");

  const none = await finding("Banner discloses the build number\nread from the response");
  assert.doesNotMatch(none.text, NOTE, "a finding with no resource citation draws no note");

  const two = await finding(`Redirect is open\nseen with R${owned.id}, R98 and R99, and R98 again`);
  assert.equal(NOTE.exec(two.text)?.[1], "R98, R99", "each undefined id is named once, the defined one is not");

  const amended = await act({ action: "amend", id: fine.id, text: "Cookie lacks the secure flag\nmeasured with the rig (R96)", note: "citation changed" });
  assert.equal(NOTE.exec(amended.text)?.[1], "R96", "an amend that introduces an undefined id is noted too");
}

// ---- B. swarm horde: project-corpus resources are known, sibling-only ids are not ----------------
{
  const project = files.initHordeDir(fs.mkdtempSync(path.resolve(".tmp/horde-issue193-swarm-")));
  const h1 = files.initHordeDirAt(path.join(project, "swarms", "s1", "h1"));
  const h2 = files.initHordeDirAt(path.join(project, "swarms", "s1", "h2"));
  assert.equal(citations.projectCorpusDir(h1), project, "a swarm horde's corpus is the project .horde");
  // Ids are per registry: give each directory a distinct id so the test tells them apart.
  const seed = async (dir, count, name) => {
    let last;
    for (let i = 0; i < count; i++) last = (await resources.claimResource(dir, "member-9", { name: `${name} ${i}`, note: `${name} note ${i}` })).resource;
    return last.id;
  };
  const corpusId = await seed(project, 3, "corpus set");
  const siblingId = await seed(h2, 5, "sibling rig");
  const ownId = await seed(h1, 1, "own rig");
  assert.deepEqual([ownId, corpusId, siblingId], [1, 3, 5]);
  const { finding } = await makeHorde(h1, "s1-h1");
  const siblings = [{ label: "h2", hordeDir: h2 }];

  const carried = await finding(`Carried dataset reproduces it\nfrom the corpus set (R${corpusId})`, siblings);
  assert.doesNotMatch(carried.text, NOTE, "a project-corpus resource is not flagged");
  const borrowed = await finding(`Sibling rig reproduces it\nfrom the sibling rig (R${siblingId})`, siblings);
  assert.equal(NOTE.exec(borrowed.text)?.[1], `R${siblingId}`, "an id only a sibling horde defines is noted");
  assert.match(borrowed.text, /A sibling horde's resource is cited by its path, not its R#\./);
  const missing = await finding(`Second path reproduces it\nfrom R${corpusId} and R50`, siblings);
  assert.equal(NOTE.exec(missing.text)?.[1], "R50", "an id absent from every registry is still flagged in a swarm horde");
  assert.deepEqual(citations.undefinedResourceCitations(h1, `R${ownId} R${corpusId} R${siblingId} R50`), [siblingId, 50]);
}

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: horde-postmortem-issue193-test");
