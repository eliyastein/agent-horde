// #253: a finding filed without idea= was refused with "claim the work before reporting it". A
// member that already held its claim re-claimed, closed and dropped the idea, and never filed.
// The refusal now names the missing parameter and the ideas the caller holds.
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
const actions = await jiti.import("../src/tool/actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-postmortem-issue253-"));
const hordeDir = initHordeDir(cwd);
const runId = "20261228-160000";
fs.mkdirSync(path.join(hordeDir, "runs", runId), { recursive: true });
fs.writeFileSync(path.join(hordeDir, "runs", runId, "TASK.md"), "Members: 3\n");
await appendRunHeading(hordeDir, runId, "issue 253 fixture");

let call = 0;
const act = (actor, params) => actions.runHordeAction(hordeDir, actor, params, runId, { attempt: "a1", requestId: `act-${++call}` });
const finding = (actor, extra = {}) => act(actor, {
  action: "finding", text: "The locator frame is accepted by name alone\nNo origin check precedes the call at src/a.ts:10.",
  support: "derived", concern: "locator-name-only", concernDef: "frame discovery by name with no origin check", ...extra,
});
const claimNew = async (actor, text) => {
  const idea = await act(actor, { action: "idea", text });
  await act(actor, { action: "claim", id: idea.id });
  return idea.id;
};

await assert.rejects(finding("member-1"), /^Error: horde: finding is missing the idea parameter, the id of the idea this result belongs to\. You hold no idea: claim one, or add and claim one, then repeat the call with idea=<its id>$/);

const first = await claimNew("member-1", "audit the frame locator for sender checks");
await claimNew("member-2", "audit the reply listener for origin pinning");
await assert.rejects(finding("member-1"), new RegExp(`missing the idea parameter.*You hold #${first}: repeat the call with idea=${first}$`), "another member's claim is not offered");

const second = await claimNew("member-1", "enumerate outbound sends with a wildcard target");
await assert.rejects(finding("member-1"), new RegExp(`You hold #${first}, #${second}: repeat the call with idea=<the one this result belongs to>$`));

const filed = await finding("member-1", { idea: first });
assert.match(filed.text, /F\d+/, "the same call with idea= is recorded");

console.log(`PASS: issue 253 finding idea hint (${cwd})`);
