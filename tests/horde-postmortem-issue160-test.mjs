// #160: an idea closed as "dup of #N" hands its scope to #N. The close is refused when #N cannot
// carry it, the closer is told whose result the scope now rests on, and the member who closes #N
// is told that its close covers the duplicate too.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
const board = await jiti.import("../src/ledger/board.ts");
const ideas = await jiti.import("../src/ledger/ideas.ts");
const actions = await jiti.import("../src/tool/actions.ts");
const dup = await jiti.import("../src/tool/duplicate-close.ts");

// ---- A: which notes name a surviving idea -------------------------------------------------------
assert.equal(dup.duplicateTarget("dup of #2"), 2);
assert.equal(dup.duplicateTarget("Duplicate of idea #14: same probe"), 14);
assert.equal(dup.duplicateTarget("covered by #3, nothing left"), 3);
assert.equal(dup.duplicateTarget("folded into #7"), 7);
assert.equal(dup.duplicateTarget("no cookie is partitioned; see #2 for the method"), undefined, "a mention is not a duplicate close");
assert.equal(dup.duplicateTarget("dup of the storage idea"), undefined, "no id, nothing to check");
assert.equal(dup.duplicateTarget(undefined), undefined);

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-160-"));
try {
  const hordeDir = initHordeDir(cwd);
  const runId = "20261225-130000";
  await board.appendRunHeading(hordeDir, runId, "duplicate close fixture");
  const act = (member, params) => actions.runHordeAction(hordeDir, member, params, runId);
  const add = async (member, text) => (await ideas.addIdea(hordeDir, member, text)).idea.id;
  const state = (id) => ideas.listIdeas(hordeDir).find((idea) => idea.id === id);

  const cookies = await add("member-1", "Probe third-party cookie blocking across the three engines");
  const storage = await add("member-2", "Probe storage partitioning, the Storage Access API and CHIPS");
  const frames = await add("member-3", "Measure frame ancestor policy on the embed endpoints");
  const fonts = await add("member-3", "Fingerprint surface of the local font enumeration call");
  const timers = await add("member-2", "Timer resolution under cross-origin isolation headers");
  await ideas.claimIdea(hordeDir, "member-1", cookies);

  // ---- B: a duplicate of an idea that cannot carry the scope is refused, and nothing changes ----
  await assert.rejects(
    act("member-2", { action: "rule-out", id: storage, text: "dup of #99", unchecked: "" }),
    new RegExp(`^Error: horde: #${storage} is closed as a duplicate of #99, which does not exist; name the idea that carries its scope$`),
  );
  await assert.rejects(
    act("member-2", { action: "rule-out", id: storage, text: `dup of #${storage}`, unchecked: "" }),
    new RegExp(`^Error: horde: #${storage} cannot be closed as a duplicate of itself; name the idea that carries its scope$`),
  );
  assert.equal(state(storage).mark, " ", "a refused close leaves the idea open");

  // ---- C: duplicate of an idea another member holds: closed, and the closer is told who carries it
  const ruled = await act("member-2", { action: "rule-out", id: storage, text: `dup of #${cookies}`, unchecked: "" });
  assert.equal(state(storage).mark, "!", "the duplicate is closed");
  assert.ok(
    ruled.text.includes(
      `\nNote: #${storage} is closed as a duplicate of #${cookies} ("Probe third-party cookie blocking across the three engines"), which member-1 holds. ` +
        `member-1 is told at its close that it covers #${storage} too.`,
    ),
    ruled.text,
  );

  // ---- D: the surviving idea's owner is told at its close what it now stands for ----------------
  const done = await act("member-1", { action: "done", id: cookies, text: "cookie matrix published; storage left as hypotheses" });
  assert.ok(
    done.text.includes(
      `\nNote: #${storage} ("Probe storage partitioning, the Storage Access API and CHIPS") was closed as a duplicate of #${cookies}, so this close covers its scope too. ` +
        "If part of that scope was not executed, add an idea for it so it is not read as covered.",
    ),
    done.text,
  );

  // ---- E: duplicate of an idea already closed: the closer sees that result ----------------------
  await ideas.claimIdea(hordeDir, "member-3", frames);
  const late = await act("member-3", { action: "done", id: frames, text: `same as #${cookies}` });
  assert.ok(
    late.text.includes(
      `\nNote: #${frames} is closed as a duplicate of #${cookies} ("Probe third-party cookie blocking across the three engines"), which is already closed: ` +
        `cookie matrix published; storage left as hypotheses. Anything #${frames} names that #${cookies}'s result does not cover is now covered by no idea; add it as a new idea.`,
    ),
    late.text,
  );

  // ---- F: duplicate of a rule-out that declared unchecked scope names that scope ----------------
  const viaRuleOut = await act("member-3", { action: "rule-out", id: fonts, text: `covered by #${storage}`, unchecked: "" });
  assert.doesNotMatch(viaRuleOut.text, /It declared unchecked scope/, "the storage rule-out declared none");
  await act("member-2", { action: "rule-out", id: timers, text: "no coarse timer in any engine", unchecked: "Safari not tested" });
  const extra = await add("member-1", "Clock skew exposure through the performance timeline");
  const gaps = await act("member-1", { action: "rule-out", id: extra, text: `dup of #${timers}`, unchecked: "" });
  assert.match(gaps.text, new RegExp(`which is already closed: no coarse timer in any engine \\| not checked: Safari not tested\\. It declared unchecked scope \\(Safari not tested\\)\\. Anything #${extra} names`));

  // ---- G: duplicate of an idea nobody holds ------------------------------------------------------
  const open = await add("member-2", "Referrer policy defaults on navigations from the widget");
  const twin = await add("member-1", "Outbound link header leak from the widget iframe");
  const unheld = await act("member-1", { action: "rule-out", id: twin, text: `dup of #${open}`, unchecked: "" });
  assert.match(unheld.text, new RegExp(`which nobody holds\\. Its scope is covered only once someone claims and finishes #${open}\\.`));

  // ---- H: closes that name no duplicate, and ideas with no duplicates, get no note ---------------
  await ideas.claimIdea(hordeDir, "member-2", open);
  const plural = await act("member-2", { action: "done", id: open, text: "strict-origin-when-cross-origin everywhere" });
  assert.match(plural.text, new RegExp(`#${twin} \\(".*"\\) was closed as a duplicate of #${open}`), "one duplicate, singular wording");
  const plain = await add("member-3", "Service worker scope on the embed origin");
  await ideas.claimIdea(hordeDir, "member-3", plain);
  const quiet = await act("member-3", { action: "done", id: plain, text: `scope is /embed/ only; method as in #${cookies}` });
  assert.doesNotMatch(quiet.text, /Note: #\d+ .*duplicate/, "a mention of another idea is not a duplicate close");

  // ---- I: two duplicates of one idea are both named ----------------------------------------------
  const base = await add("member-1", "Permissions policy inheritance into nested frames");
  const d1 = await add("member-2", "Camera permission delegation to the nested widget");
  const d2 = await add("member-3", "Geolocation delegation chain through two iframes");
  await ideas.claimIdea(hordeDir, "member-1", base);
  await act("member-2", { action: "rule-out", id: d1, text: `dup of #${base}`, unchecked: "" });
  await act("member-3", { action: "rule-out", id: d2, text: `duplicate of #${base}`, unchecked: "" });
  const both = await act("member-1", { action: "done", id: base, text: "inheritance table published" });
  assert.match(both.text, new RegExp(`#${d1} \\(".*"\\), #${d2} \\(".*"\\) were closed as a duplicate of #${base}, so this close covers their scope too\\.`));

  // ---- J: a claim refused as the same work rules the idea out as a duplicate; its holder is told
  const held = await add("member-1", "probe cloakwise c parameter content type flip");
  const same = await add("member-2", "verify cloakwise c parameter header flip behaviour");
  assert.notEqual(same, held, "the two ideas pass the add-time duplicate check");
  await ideas.claimIdea(hordeDir, "member-1", held);
  await assert.rejects(act("member-2", { action: "claim", id: same }), new RegExp(`idea #${same} is the same work as #${held} held by member-1`));
  assert.equal(state(same).note, `dup of #${held}`, "the refused claim ruled the idea out as a duplicate");
  const holder = await act("member-1", { action: "done", id: held, text: "three providers enumerated" });
  assert.match(holder.text, new RegExp(`Note: #${same} \\(".*"\\) was closed as a duplicate of #${held}, so this close covers its scope too\\.`));
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
console.log("PASS: horde-postmortem-issue160-test");
