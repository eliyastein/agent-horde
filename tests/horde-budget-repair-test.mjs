// #232: a budget stop is followed by one repair round paid from the dollars held back for it.
// Doubles as the fake child. Default: a reviewer refutes the broken artifact and its owner fixes
// it, each message costing two cents. BURN: the session spends a cent every 20ms until stopped.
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
const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
const { inboxFor } = await jiti.import("../src/tool/inbox.ts");
const { collaborationState } = await jiti.import("../src/ledger/collaboration.ts");
const say = (text, cost) => process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: cost } } } }) + "\n");

if (process.argv.includes("--mode")) {
  const ctx = { hordeDir: process.env.PI_HORDE_DIR, runId: process.env.PI_HORDE_RUN, actor: process.env.PI_HORDE_NAME, attempt: process.env.PI_HORDE_ATTEMPT };
  const runDir = path.join(ctx.hordeDir, "runs", ctx.runId);
  fs.writeFileSync(path.join(runDir, `${ctx.actor}.sentinel-seen`), String(fs.existsSync(path.join(runDir, ".stop-clean"))));
  if (process.env.BUDGET_REPAIR_BURN) {
    setInterval(() => say("burning", 0.01), 20);
    await new Promise(() => {});
  }
  const act = async (params) => JSON.parse((await runCollaborationAction(ctx, params)).text);
  for (const q of inboxFor(ctx)) {
    const artifact = collaborationState(ctx.hordeDir, ctx.runId).artifacts.find((a) => a.id === q.target);
    if (ctx.actor === artifact.owner) {
      fs.writeFileSync(path.join(runDir, artifact.path), "fixed: negative=unknown\n");
      const next = (await act({ action: "artifact", target: artifact.id, revision: artifact.hash, artifactPath: artifact.path, criteria: "negative unknown" })).artifact;
      await act({ action: "respond", target: q.id, revision: next.hash, text: "published the repaired scanner" });
    } else {
      const evidence = (await act({ action: "attach", target: artifact.id, relation: "contradicts", text: "negative control fails" })).evidenceRecord;
      await act({ action: "review", target: artifact.id, revision: artifact.hash, verdict: "refutes", support: "tested", checked: "one control", unchecked: "", refs: [evidence.id], text: "fixture review" });
    }
  }
  say("repair complete", 0.02);
} else {
  const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
  const { drainRepairs } = await jiti.import("../src/run/repair.ts");
  const { stopReason } = await jiti.import("../src/run/schedule.ts");
  const { readEvents } = await jiti.import("../src/ledger/events.ts");
  const { newMemberState } = await jiti.import("../src/member.ts");
  const { writeCleanStop, readCleanStop } = await jiti.import("../src/ledger/run-signals.ts");
  fs.mkdirSync(".tmp", { recursive: true });
  const BUDGET_LABEL = "stopped at budget";
  let serial = 0;

  /** A two-member run as a budget stop leaves it: stopped, every member labelled, sentinel on disk. */
  const stoppedRun = async ({ spent, stopLabel = BUDGET_LABEL, budgetHit = true }) => {
    const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-budget-repair-"));
    const hordeDir = initHordeDir(cwd);
    const id = `20261226-00000${++serial}`;
    const runDir = path.join(hordeDir, "runs", id);
    fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "TASK.md"), "Members: 2\n");
    fs.writeFileSync(path.join(runDir, "SYSTEM.md"), "fixture");
    fs.writeFileSync(path.join(runDir, "artifacts/scanner.txt"), "broken: negative=tracker\n");
    await runCollaborationAction({ hordeDir, runId: id, actor: "member-1" }, { action: "artifact", artifactPath: "artifacts/scanner.txt", criteria: "negative unknown" });
    const lifetime = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: spent / 2 };
    const members = [1, 2].map((n) => Object.assign(newMemberState(n), { status: "done", endCause: "completed", turns: 50, lifetimeTurns: 50, toolCalls: 1, lifetime: { ...lifetime }, stoppedBy: stopLabel }));
    writeCleanStop(runDir, { runId: id, members: [], at: new Date().toISOString(), label: "budget" });
    const run = {
      id, runDir, hordeDir, count: 2, cwd, prompt: "budget repair fixture", members, startedAt: Date.now(), controllers: new Map(), procs: new Map(),
      controller: new AbortController(), verifier: "member-2", canary: "ok", budget: 1,
      stopped: true, userStop: true, stopLabel, cleanStopNames: ["member-1", "member-2"], cleanStopUntil: Date.now() + 90_000,
      cleanStopTimer: setTimeout(() => { throw new Error("the budget stop's timer fired during the repair round"); }, 60_000),
    };
    run.cleanStopTimer.unref();
    const swarm = { id, budget: 1, budgetHit, runs: [run] };
    const launch = { run, swarm, state: { disposed: false }, roles: ["owner", "review"], ctx: { cwd, hasUI: false, isProjectTrusted: () => true } };
    const events = () => readEvents(hordeDir, id);
    return { run, swarm, launch, members, runDir, events };
  };
  const seen = (runDir, name) => fs.readFileSync(path.join(runDir, `${name}.sentinel-seen`), "utf8");

  // ---- the round runs on a budget-stopped run, once, on the dollars left ----------------
  const a = await stoppedRun({ spent: 0.9 });
  await drainRepairs(a.launch);
  const start = a.events().find((e) => e.action === "phase-start" && e.payload.phase === "repair");
  assert.ok(start, "a repair phase ran after the budget stop");
  assert.equal(start.payload.afterBudgetStop, true);
  assert.equal(start.payload.usd.toFixed(2), "0.10", "the pool is what is left under the ceiling");
  assert.deepEqual(a.members.map((m) => m.repairs), [1, 1], "one attempt per member: the reviewer refutes, the owner fixes, nobody is served twice");
  assert.equal(seen(a.runDir, "member-1"), "false", "the stop sentinel is gone before an attempt starts, so its tools are not refused");
  assert.equal(readCleanStop(a.runDir), undefined);
  assert.equal(a.run.cleanStopTimer, undefined, "the stop's hard-kill timer is cancelled");
  assert.equal(a.run.budgetRepair, false, "the flag is dropped when the round ends");
  assert.equal(a.run.stopped, true, "the run still counts as stopped");
  assert.equal(a.run.stopLabel, BUDGET_LABEL);
  const starts = a.events().filter((e) => e.action === "repair-start");
  assert.equal(starts.length, 2);
  assert.ok(starts.every((e) => e.payload.allowance.usd > 0 && e.payload.allowance.usd <= 0.1 + 1e-9), "every attempt carries a dollar cap within the pool");
  assert.equal(starts[0].payload.allowance.usd.toFixed(2), "0.10", "a lone queued member gets the whole pool");
  assert.equal(starts[1].payload.allowance.usd.toFixed(2), "0.08", "the next gets what the first left");
  const end = a.events().find((e) => e.action === "phase-end" && e.payload.phase === "repair");
  assert.equal(end.payload.usd.toFixed(2), "0.04", "the phase records what the round spent");
  const thread = collaborationState(a.run.hordeDir, a.run.id).messages.find((m) => m.blocking);
  assert.equal(thread.state, "responded", "the owner answered the correction the round raised");
  assert.equal(stopReason(a.launch), "user-stop", "after the round the run is stopped again for everything else");

  // ---- no round after any other stop, or when the budget was never hit ------------------
  for (const [name, options] of [["a user stop", { spent: 0.9, stopLabel: "stopped by user" }], ["a stop with no budget trip", { spent: 0.9, budgetHit: false }]]) {
    const b = await stoppedRun(options);
    await drainRepairs(b.launch);
    assert.ok(!b.events().some((e) => e.action === "repair-start" || (e.action === "phase-start" && e.payload.phase === "repair")), `${name} gets no repair round`);
    assert.ok(readCleanStop(b.runDir), `${name} keeps its sentinel`);
    clearTimeout(b.run.cleanStopTimer);
  }

  // ---- a later stop ends the round ------------------------------------------------------
  const live = { run: { stopped: true, userStop: true, budgetRepair: true, controller: new AbortController() }, state: { disposed: false } };
  assert.equal(stopReason(live), undefined, "the round is not stopped by the budget stop it follows");
  live.run.budgetRepair = false;
  assert.equal(stopReason(live), "user-stop", "a stop that clears the flag stops the round");
  live.run.budgetRepair = true;
  live.run.controller.abort();
  assert.equal(stopReason(live), "master-abort", "a hard stop reaches the round too");

  // ---- too little left: no attempt, and the refusal is recorded --------------------------
  const c = await stoppedRun({ spent: 0.999 });
  await drainRepairs(c.launch);
  assert.ok(!c.events().some((e) => e.action === "repair-start"));
  const skipped = c.events().find((e) => e.action === "repair-skipped");
  assert.equal(skipped.payload.reason, "run-budget");
  assert.ok(skipped.payload.remaining < skipped.payload.estimate, "what is left is under the floor of four average turns");
  assert.deepEqual(c.run.budgetSkipped, ["member-2 (repair)"]);

  // ---- the dollar cap: asked to wrap up near it, stopped at it ----------------------------
  process.env.BUDGET_REPAIR_BURN = "1";
  const d = await stoppedRun({ spent: 0.9 });
  await drainRepairs(d.launch);
  delete process.env.BUDGET_REPAIR_BURN;
  const burned = d.events().find((e) => e.action === "repair-end");
  assert.equal(burned.payload.stopReason, "budget", "an attempt that reaches its dollar cap is stopped for it");
  assert.equal(burned.payload.wrapUp, "budget", "and was asked to wrap up a few turns before");
  assert.ok(burned.payload.usage.cost >= 0.1 - 1e-9 && burned.payload.usage.cost <= 0.13, `the cap holds to within a turn or two: ${burned.payload.usage.cost}`);
  assert.equal(d.events().filter((e) => e.action === "repair-start").length, 1, "the spent pool funds nobody else");

  console.log("PASS: horde-budget-repair-test");
  process.exit(0);
}
