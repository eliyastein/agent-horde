// #106: `/agent-horde --continue` reruns the directory's most recent run with its recorded prompt
// and roster. The prior run's ledger stays in place, so the new run inherits it.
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
const { parseHordeArgs } = await jiti.import("../src/args.ts");
const { resumeRunArgs } = await jiti.import("../src/run/setup.ts");

// ---- parsing ----------------------------------------------------------------------------------
assert.deepEqual(parseHordeArgs("--continue"), { kind: "continue", dashboard: undefined, noVerifier: undefined, untilStop: undefined, budget: undefined, contextCap: undefined });
assert.equal(parseHordeArgs("continue").kind, "continue", "bare 'continue' is accepted too");
assert.equal(parseHordeArgs("--budget=5 --continue").budget, 5, "launch-flag overrides apply to --continue");
assert.equal(parseHordeArgs("--continue redo it").kind, "usage", "--continue takes no prompt");

// ---- resume from a run's MANIFEST -------------------------------------------------------------
const mkRun = (prompt, roles, id = "20261130-010101") => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-continue-"));
  const runDir = path.join(cwd, ".horde", "runs", id);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "MANIFEST.json"), JSON.stringify({ settings: { prompt, roles } }));
  return cwd;
};

// Unpartitioned 4-member run with a verifier: same count + prompt, no noVerifier, not planned.
const r1 = resumeRunArgs(mkRun("audit the repo", ["", "", "", "You are the verifier. Reproduce ..."]), {});
assert.deepEqual(r1, { args: { kind: "run", hordes: 1, count: 4, prompt: "audit the repo" }, planned: false });

// A run started with --no-verifier (3 empty roles): the continued run carries noVerifier.
const r2 = resumeRunArgs(mkRun("audit again", ["", "", ""]), {});
assert.equal(r2.args.noVerifier, true, "no verifier is preserved");
assert.equal(r2.planned, false);

// A planned run (a non-verifier role carries a slice): flagged planned so the handler can warn.
const r3 = resumeRunArgs(mkRun("partitioned task", ["slice A", "slice B", "You are the verifier. ..."]), {});
assert.equal(r3.planned, true, "a planned run is flagged");
assert.equal(r3.args.count, 3);

// Overrides from launch flags flow through.
const r4 = resumeRunArgs(mkRun("with budget", ["", "", "", "You are the verifier. ..."]), { budget: 3, untilStop: true });
assert.equal(r4.args.budget, 3);
assert.equal(r4.args.untilStop, true);

// A swarm run and an empty directory both report a clear error instead of launching.
assert.match(resumeRunArgs(mkRun("swarm", ["", "", ""], "20261130-020202-h1"), {}).error, /swarm/);
assert.match(resumeRunArgs(fs.mkdtempSync(path.join(os.tmpdir(), "horde-empty-")), {}).error, /no previous run/);

// A corrupt/hand-edited manifest with an out-of-range roster is rejected, not launched (defense in depth).
assert.match(resumeRunArgs(mkRun("too many", Array.from({ length: 50 }, () => "")), {}).error, /out-of-range member count/);

console.log("PASS: horde-continue-test");
