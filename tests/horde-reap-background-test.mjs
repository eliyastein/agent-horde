// A member that starts a listener with `nohup ... &` leaves it running after its bash command and
// its own process exit. At finalize the run stops every process still carrying its mark
// (PI_HORDE_RUN plus PI_HORDE_DIR, which members pass to everything they start), and nothing else.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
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
const { markedProcesses, reapRunProcesses } = await jiti.import("../src/run/reap.ts");

if (!["linux", "darwin"].includes(process.platform)) {
  console.log(`SKIP: background reaping is not implemented on ${process.platform}`);
  process.exit(0);
}

fs.mkdirSync(".tmp", { recursive: true });
const tmp = fs.mkdtempSync(path.resolve(".tmp/horde-reap-"));
const hordeDir = path.join(tmp, "with space", ".horde");
const runId = `20261221-${process.pid}`;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// Detached and unreferenced, like a `nohup ... &` child whose bash has exited.
const start = (env, script = "setInterval(() => {}, 1000)") => {
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  child.unref();
  return child.pid;
};
const waitFor = async (check) => {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((r) => setTimeout(r, 100));
};

const mark = { PI_HORDE_RUN: runId, PI_HORDE_DIR: hordeDir };
const left = start(mark);
const ignoresTerm = start(mark, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)");
const otherRun = start({ PI_HORDE_RUN: `${runId}-other`, PI_HORDE_DIR: hordeDir });
const otherProject = start({ PI_HORDE_RUN: runId, PI_HORDE_DIR: path.join(tmp, "elsewhere", ".horde") });
const unmarked = start({});

try {
  await waitFor(() => markedProcesses(runId, hordeDir).length === 2);
  const found = markedProcesses(runId, hordeDir).map((p) => p.pid).sort();
  assert.deepEqual(found, [left, ignoresTerm].sort(), "only processes carrying both marks are found");
  assert.ok(markedProcesses(runId, hordeDir).every((p) => p.command.includes(process.execPath) || p.command.includes("node")), "the command is reported without the environment");

  const results = await reapRunProcesses(runId, hordeDir, 1_000);
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.status === "ok"), JSON.stringify(results));
  assert.equal(results.find((r) => r.name.endsWith(String(left)))?.detail, "stopped");
  assert.equal(results.find((r) => r.name.endsWith(String(ignoresTerm)))?.detail, "stopped with SIGKILL", "a process ignoring SIGTERM is killed");
  await waitFor(() => !alive(left) && !alive(ignoresTerm));
  assert.equal(alive(left), false);
  assert.equal(alive(ignoresTerm), false);

  assert.equal(alive(otherRun), true, "another run's process is left alone");
  assert.equal(alive(otherProject), true, "the same run id in another project is left alone");
  assert.equal(alive(unmarked), true, "an unmarked process is left alone");
  assert.deepEqual(await reapRunProcesses(runId, hordeDir, 1_000), [], "nothing left to reap");
} finally {
  for (const pid of [left, ignoresTerm, otherRun, otherProject, unmarked]) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// End to end: finalizeRun stops the run's leftover process and REPORT.md names it, unless cleanup is off.
{
  const files = await jiti.import("../src/ledger/files.ts");
  const board = await jiti.import("../src/ledger/board.ts");
  const finalize = await jiti.import("../src/run/finalize.ts");
  const { newMemberState } = await jiti.import("../src/member.ts");
  const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-reap-e2e-"));
  const realHordeDir = files.initHordeDir(cwd);
  process.env.PI_HORDE_POSTMORTEM = "off";
  process.env.PI_HORDE_DELIVERABLE = "off";
  const finalizeOnce = async (id) => {
    const runDir = path.join(realHordeDir, "runs", id);
    fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 2\n");
    await board.appendRunHeading(realHordeDir, id, `reap fixture ${id}`);
    const run = {
      id, hordeDir: realHordeDir, runDir, prompt: "p", count: 2, cwd,
      members: [1, 2].map((n) => Object.assign(newMemberState(n), { status: "done", endCause: "completed" })),
      startIdeaId: 0, startClosedIdeaIds: [], startFactId: 0, startedAt: Date.now(), stopped: false, cleanStopNames: [],
      controller: new AbortController(), controllers: new Map(), procs: new Map(), resets: [],
    };
    const swarm = { id, dir: undefined, hordeDir: realHordeDir, cwd, prompt: "p", hordes: 1, count: 2, startedAt: run.startedAt, runs: [run] };
    await finalize.finalizeRun({ disposed: false, active: swarm, pi: { sendMessage: () => {} } }, swarm, run);
    return fs.readFileSync(path.join(runDir, "REPORT.md"), "utf8");
  };
  const kept = start({ PI_HORDE_RUN: "20261221-000001", PI_HORDE_DIR: realHordeDir });
  const reaped = start({ PI_HORDE_RUN: "20261221-000002", PI_HORDE_DIR: realHordeDir });
  try {
    await waitFor(() => markedProcesses("20261221-000002", realHordeDir).length === 1);
    process.env.PI_HORDE_CLEANUP = "off";
    await finalizeOnce("20261221-000001");
    assert.equal(alive(kept), true, "PI_HORDE_CLEANUP=off leaves member processes running");
    delete process.env.PI_HORDE_CLEANUP;
    const report = await finalizeOnce("20261221-000002");
    await waitFor(() => !alive(reaped));
    assert.equal(alive(reaped), false, "finalize stops the process the run's member left running");
    assert.match(report, new RegExp(`member background process ${reaped}`), "REPORT.md names the stopped process");
  } finally {
    for (const pid of [kept, reaped]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

console.log("PASS: finalize stops processes members left running, and only those");
