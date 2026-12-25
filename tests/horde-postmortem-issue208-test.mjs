// #208: finding metadata the tool accepted without a word. A delta that shares nothing with the
// finding it extends, and support=tested/reproduced on text that describes offline analysis, are
// still recorded, and the receipt now says what the label means while the member can fix it.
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
const findings = await jiti.import("../src/ledger/findings.ts");
const actions = await jiti.import("../src/tool/actions.ts");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-208-"));
try {
  const hordeDir = initHordeDir(cwd);
  const runId = "20261225-120000";
  await board.appendRunHeading(hordeDir, runId, "metadata fixture");

  const parent = await findings.addFinding(
    hordeDir,
    runId,
    "member-1",
    "The session cookie on portal.example.com lacks the Secure attribute\nSeen in the Set-Cookie header of /login.",
    { support: "tested", concern: "cookie-flags", concernDef: "session cookie attributes on the portal" },
  );
  assert.equal(parent.deltaAdvisory, undefined, "a finding filed without deltaOf gets no delta note");
  const delta = (author, text) => findings.addFinding(hordeDir, runId, author, text, { support: "tested", concern: "cookie-flags", deltaOf: parent.finding.id });

  // ---- A: a delta about another host and another technique is recorded with a note -------------
  const unrelated = await delta("member-2", "Directory listing is enabled on files.example.org\nGET /backup/ returns an index of archives.");
  assert.ok(unrelated.finding.id > parent.finding.id && unrelated.finding.deltaOf === parent.finding.id, "the delta is still recorded");
  assert.match(unrelated.deltaAdvisory, new RegExp(`^this shares no identifier or term with F${parent.finding.id} \\("The session cookie on portal\\.example\\.com lacks the Secure attribute"\\)`));
  assert.match(unrelated.deltaAdvisory, /deltaOf adds evidence for the same claim/);
  assert.match(unrelated.deltaAdvisory, /refile it as its own finding with supersedes naming this one$/);

  // ---- B: a delta on the same claim gets none: a shared entity, or a shared claim word ----------
  const sameHost = await delta("member-2", "Also over plain HTTP: portal.example.com sends the value on port 80\ncurl -v shows it.");
  assert.equal(sameHost.deltaAdvisory, undefined, "a shared host is enough");
  const sameTerm = await delta("member-3", "A second browser confirms the cookie is sent without TLS\nFirefox devtools show it on the redirect.");
  assert.equal(sameTerm.deltaAdvisory, undefined, "a shared word of the parent's claim line is enough");

  // ---- C: the claim line is what counts, not words buried in the parent's body ------------------
  const bodyOnly = await delta("member-3", "The header parser accepts duplicate names\nTwo Host lines reach the backend.");
  assert.match(bodyOnly.deltaAdvisory, /shares no identifier or term/, "'header' appears only in the parent's body, so it does not relate the delta");

  // ---- D: support notes ---------------------------------------------------------------------------
  const note = actions.executionSupportNote;
  assert.match(
    note("tested", "Offline scan of the retained captures shows 14 hosts with the flag unset."),
    /^support=tested says you executed this claim in this run, and the text says "Offline"\. If the result comes from analysis of existing data or source, amend it with support=derived or sourced; if only part was executed, say which part in the text$/,
  );
  assert.match(note("reproduced", "Confirmed by code reading of the handler."), /support=reproduced .* "code reading"/);
  assert.match(note("tested", "The second host was not re-run; values are from saved logs."), /"not re-run"/);
  assert.equal(note("tested", "Ran curl -v against /login; the header lacks Secure."), undefined, "an executed test gets no note");
  assert.equal(note("derived", "Offline scan of the retained captures."), undefined, "derived already says it was not executed");
  assert.equal(note("sourced", "By inspection of the vendor document."), undefined);
  assert.equal(note(undefined, "offline"), undefined);
  assert.equal(note("tested", "The runner goes offlinemode later."), undefined, "a longer word is not a match");

  // ---- E: the member's task text carries both definitions ---------------------------------------
  const prompt = fs.readFileSync(new URL("../src/prompt.ts", import.meta.url), "utf-8");
  assert.match(prompt, /reproduced and tested mean you executed the claim in\s+this run; analysis of retained captures, logs or source is derived or sourced/);
  assert.match(prompt, /deltaOf is for\s+more evidence of the same claim, not a new subject/);
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
console.log("PASS: horde-postmortem-issue208-test");
