import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createJiti } from "./harness.mjs";

// Fake pi child, including one ordinary member and one automatic follow-up task.
if (process.argv.includes("--mode")) {
  const watcher = process.env.PI_HORDE_NAME === "sauron";
  if (watcher) {
    const { postBoard } = await createJiti(import.meta.url).import("../src/ledger/board.ts");
    await postBoard(process.env.PI_HORDE_DIR, process.env.PI_HORDE_NAME, "sauron: Comparison complete");
  }
  const text = watcher ? "Recorded results" : "I cannot complete the comparison.";
  const usage = { input: 10, output: 5, cost: { total: watcher ? 0 : 0.25 } };
  console.log(JSON.stringify({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage,
  } }));
  await delay(Number(process.env.SAURON_TEST_MEMBER_MS ?? 100));
} else {
  process.env.PI_HORDE_DELIVERABLE = "off";
  process.env.PI_HORDE_POSTMORTEM = "off";
  process.env.PI_HORDE_REPAIR_ROUNDS = "0";
  const jiti = createJiti(import.meta.url);
  const { parseHordeArgs } = await jiti.import("../src/args.ts");
  const { handleHordeCommand } = await jiti.import("../src/run/command.ts");
  const { Sauron } = await jiti.import("../src/run/sauron.ts");
  const { swarmSpend } = await jiti.import("../src/run/budget.ts");
  assert.equal(parseHordeArgs("plan 2 --sauron a; b").sauron, true);
  assert.equal(parseHordeArgs("--continue --sauron").sauron, true);
  assert.equal(parseHordeArgs("--sauron status").kind, "usage");
  assert.equal(parseHordeArgs("1 test --sauron").sauron, undefined);
  fs.mkdirSync(".tmp", { recursive: true });
  const cwd = fs.mkdtempSync(path.resolve(".tmp/sauron-"));
  const state = { pi: { sendMessage() {} } };
  const primary = { provider: "main", id: "original", name: "Original" };
  const backup = { provider: "test", id: "watcher", name: "Watcher" };
  const notes = [];
  const proposal = { source: "member-1", reason: "refusal", task: "Compare the two files" };
  let scans = 0;
  const ctx = {
    cwd, hasUI: true, model: primary, isProjectTrusted: () => true,
    ui: {
      notify: (s) => notes.push(s), setWidget() {}, setStatus() {},
      custom: async () => backup, select: () => assert.fail("unexpected approval prompt"),
    },
    modelRegistry: {
      getAvailable: () => [primary, backup],
      complete: async (model, input) => {
        assert.equal(model, backup);
        assert.equal(input.tools, undefined);
        scans++;
        return { role: "assistant", stopReason: "stop", usage: { input: 20, cost: { total: 0.1 } },
          content: [{ type: "text", text: JSON.stringify([proposal, proposal]) }] };
      },
    },
  };
  const invoke = (args) => handleHordeCommand(state, args, ctx);
  const until = async (ready) => {
    for (let i = 0; i < 200 && !ready(); i++) await delay(25);
    assert.ok(ready(), notes.join("\n"));
  };
  await invoke("--sauron 1 compare files");
  const swarm = state.active;
  const run = swarm.runs[0];
  const watcher = run.sauron;
  assert.equal(run.model, "main/original");
  assert.equal(run.members.length, 1);
  await until(() => run.finalized);
  const log = path.join(run.runDir, "sauron.log");
  assert.equal(scans, 1);
  assert.equal(watcher.pending.length, 0);
  assert.doesNotMatch(notes.join("\n"), /approval|agent-horde review/i);
  assert.equal(watcher.member.lifetime.input, 30);
  assert.equal(swarmSpend(swarm), 0.35);
  const output = fs.readFileSync(log, "utf8");
  assert.match(output, /test\/watcher/);
  assert.match(output, /Compare the two files/);
  assert.equal(output.match(/\[horde\] spawn:/g).length, 1);
  assert.match(watcher.line, /1 intervention/);
  const { lastBoardPostsByMember } = await jiti.import("../src/ledger/board.ts");
  assert.equal(lastBoardPostsByMember(run.hordeDir, run.id).get("sauron"), "sauron: Comparison complete");
  const { loadRunOverview } = await jiti.import("../src/dashboard-data.ts");
  const overview = loadRunOverview({ hordeDir: run.hordeDir, getActive: () => [] }, run.id);
  assert.match(overview.watcher, /1 intervention/);
  for (const file of ["SUMMARY.md", "REPORT.md"]) {
    const report = fs.readFileSync(path.join(run.runDir, file), "utf8");
    assert.match(report, /## Sauron/);
    assert.match(report, /From member-1.*Compare the two files/);
    assert.match(report, /Result: Recorded results/);
  }
  const { routeRequest } = await jiti.import("../src/dashboard.ts");
  const page = (suffix) => routeRequest({ hordeDir: run.hordeDir, getActive: () => [] }, "GET",
    new URL(`http://127.0.0.1/runs/${run.id}${suffix}`), "127.0.0.1");
  assert.match(page("").body, /members\/sauron/);
  assert.equal(page("/members/sauron").status, 200);
  assert.equal(page("/members/sauron/log").status, 200);
  assert.equal(page("/members/sauron-2").status, 400);
  const findings = page("/findings").body;
  // The heading carries the post's time, and the author's name the heading gives is not repeated (#253).
  assert.match(findings, /latest board post, \d{2}:\d{2}:\d{2}<\/h2>/);
  assert.match(findings, /<pre[^>]*>Comparison complete/);
  assert.doesNotMatch(findings, /sauron: Comparison complete/);
  assert.match(findings, /no findings/); // A post alone never creates evidence.
  const { deliverableTask } = await jiti.import("../src/run/synthesis.ts");
  assert.match(deliverableTask(run), /Sauron section of REPORT.md/);
  assert.equal(overview.totals.cost, 0.1); // The fake ordinary member writes no session file.
  assert.equal(ctx.model, primary);

  const retry = new Sauron({ run, swarm, ctx, state }, backup);
  const complete = ctx.modelRegistry.complete;
  ctx.modelRegistry.complete = async () => { throw new Error("offline"); };
  retry.observe("member-1", "", true);
  await retry.inspect();
  assert.match(retry.line, /retrying/);
  ctx.modelRegistry.complete = complete;
  await retry.inspect();
  assert.equal(retry.pending.length, 1);
  retry.stop();
  await retry.finish();
  assert.equal(retry.member.lifetime.input, 20);
  assert.equal(retry.pending.length, 0);
  assert.match(retry.line, /0 interventions/);

  // A periodic inspection starts work before finalization. Pause holds subsequent tasks.
  const periodic = new Sauron({ run, swarm, ctx, state }, backup);
  const originalInterval = globalThis.setInterval;
  let tick;
  try {
    globalThis.setInterval = (fn, ms) => {
      assert.equal(ms, 60_000);
      tick = fn;
      return { unref() {} };
    };
    periodic.start();
  } finally { globalThis.setInterval = originalInterval; }
  ctx.modelRegistry.complete = async (...args) => {
    const message = await complete(...args);
    message.content[0].text = JSON.stringify([
      proposal, { ...proposal, task: "Post comparison" }, { ...proposal, source: "member-2", task: "Verify delta" },
    ]);
    return message;
  };
  periodic.observe("member-1", "skipped", false);
  periodic.observe("member-2", "skipped verification", false);
  tick();
  await until(() => periodic.line.includes("1 intervention"));
  periodic.paused = true;
  await until(() => periodic.member.status === "done");
  assert.equal(periodic.pending.length, 1);
  periodic.paused = false;
  await periodic.finish();
  assert.match(periodic.line, /2 interventions/);
  assert.equal(periodic.member.lifetime.input, 40);
  assert.equal(periodic.pending.length, 0);
  const spawns = fs.readFileSync(log, "utf8").split("[horde] spawn:");
  assert.equal(spawns.length, 4);
  assert.match(spawns[2], /Compare the two files.*Post comparison/);
  assert.match(spawns[3], /Verify delta/);
  assert.match(spawns[3], /--approve/);
  ctx.modelRegistry.complete = complete;

  // An inspection carries the run's record, so one member's limits are not read as run-wide gaps.
  const { addFinding, findingRevision } = await jiti.import("../src/ledger/findings.ts");
  const { runCollaborationAction } = await jiti.import("../src/tool/collaboration-actions.ts");
  const { addIdea } = await jiti.import("../src/ledger/ideas.ts");
  const { runRecord } = await jiti.import("../src/run/sauron.ts");
  const file = async (title, concern) => (await addFinding(run.hordeDir, run.id, "member-1", title,
    { support: "tested", concern, concernDef: concern, concernNew: true })).finding;
  const settled = await file("Blue rose by four", "blue-delta");
  const unreviewed = await file("Red is unchanged between both files", "red-delta");
  await runCollaborationAction({ hordeDir: run.hordeDir, runId: run.id, actor: "member-2", attempt: "a1", requestId: "review-1" }, {
    action: "review", target: `F${settled.id}`, revision: findingRevision(settled), verdict: "supports", support: "reproduced",
    checked: "both files", unchecked: "", evidenceText: "read both files", text: "holds",
  });
  await addIdea(run.hordeDir, "member-1", "Check the green rows");
  const record = runRecord(run);
  assert.deepEqual(record.findings, [
    `F${settled.id} by member-1, review full: Blue rose by four`,
    `F${unreviewed.id} by member-1, review unreviewed: Red is unchanged between both files`,
  ]);
  assert.match(record.ideas.at(-1), /^#\d+ open: Check the green rows$/);
  assert.deepEqual(runRecord({ ...run, startIdeaId: 1e6 }).ideas, [], "ideas carried from an earlier run are left out");
  let sent;
  ctx.modelRegistry.complete = async (model, input) => { const [data, reminder] = input.messages[0].content.split("\n\n"); assert.match(reminder, /only the JSON array/); sent = JSON.parse(data); return complete(model, input); };
  const informed = new Sauron({ run, swarm, ctx, state }, backup);
  informed.observe("member-1", "I did not verify the blue row", false);
  await informed.inspect();
  assert.deepEqual({ findings: sent.findings, ideas: sent.ideas }, record);
  informed.stop();
  ctx.modelRegistry.complete = complete;

  // The final window asks the worker to record its work before it closes, and drops the queue.
  const { cleanStopFor, clearCleanStop, readCleanStop, writeCleanStop } = await jiti.import("../src/ledger/run-signals.ts");
  const { wrapUpText } = await jiti.import("../src/tool/wind-down.ts");
  const { readEvents } = await jiti.import("../src/ledger/events.ts");
  const solved = { runId: run.id, members: ["member-1"], at: "then", label: "solved" };
  for (const before of [solved, undefined]) {
    if (before) writeCleanStop(run.runDir, before);
    else clearCleanStop(run.runDir);
    const closing = new Sauron({ run, swarm, ctx, state }, backup);
    closing.observe("member-1", "skipped", false);
    const originalTimeout = globalThis.setTimeout;
    let ask;
    globalThis.setTimeout = (fn, ms, ...rest) => {
      if (ms === 60_000) ask = fn;
      return originalTimeout(fn, ms, ...rest);
    };
    const done = closing.finish();
    try { await until(() => ask && closing.line.includes("1 intervention")); }
    finally { globalThis.setTimeout = originalTimeout; }
    closing.pending.push({ ...proposal, task: "Queued behind the worker" });
    ask();
    const stop = cleanStopFor(run.hordeDir, run.id, "sauron");
    assert.equal(stop.label, "sauron-final");
    assert.equal(cleanStopFor(run.hordeDir, run.id, "member-1"), undefined, "only the worker is asked");
    assert.match(wrapUpText(stop.label), /final window is closing.*Unrecorded work is lost/);
    assert.equal(closing.pending.length, 0);
    await done;
    assert.match(closing.line, /1 intervention/, "the queued task never started");
    assert.deepEqual(readCleanStop(run.runDir), before, "the earlier stop request is put back");
  }
  assert.equal(readEvents(run.hordeDir, run.id).filter((e) => e.action === "sauron-wrap-up").length, 2);

  // A clean stop gives a running worker the members' wrap-up inside the grace period (#244).
  const wrapUps = () => readEvents(run.hordeDir, run.id).filter((e) => e.action === "sauron-wrap-up");
  const idle = new Sauron({ run, swarm, ctx, state }, backup);
  idle.stopClean(5_000, "stopped by user");
  assert.match(idle.line, /^sauron ended/, "with no worker running the watcher ends at once");
  assert.equal(wrapUps().length, 2, "and no wrap-up is recorded");

  writeCleanStop(run.runDir, { runId: run.id, members: ["member-1"], at: "now", label: "stop-clean" });
  const busy = new Sauron({ run, swarm, ctx, state }, backup);
  assert.equal(await busy.assign("Compare the two files once more"), undefined);
  busy.pending.push({ ...proposal, task: "Queued behind the worker" });
  busy.stopClean(5_000, "stopped by user");
  assert.match(busy.line, /^sauron wrapping up/, "the worker is left running");
  assert.equal(busy.pending.length, 0, "the queue is cancelled");
  assert.equal(cleanStopFor(run.hordeDir, run.id, "sauron")?.label, "stop-clean", "the stop request now names the worker");
  assert.ok(cleanStopFor(run.hordeDir, run.id, "member-1"), "and still names the members it had");
  assert.equal(await busy.assign("too late"), "the watcher has ended");
  busy.observe("member-1", "ignored after the stop", false);
  await busy.finish();
  assert.match(busy.line, /^sauron ended \| 1 intervention/, "no final inspection starts new work");
  assert.match(busy.results.at(-1), /Result: Recorded results$/, "the worker finished by itself");
  const recorded = wrapUps().at(-1).payload;
  assert.deepEqual({ graceMs: recorded.graceMs, by: recorded.by }, { graceMs: 5_000, by: "stopped by user" });

  // The grace period bounds the worker.
  const slow = new Sauron({ run, swarm, ctx, state }, backup);
  assert.equal(await slow.assign("Compare the two files a third time"), undefined);
  slow.stopClean(1, "stopped by user");
  await slow.finish();
  assert.doesNotMatch(slow.results.at(-1), /Recorded results/, "a worker still running at the deadline is ended");
  assert.match(slow.line, /^sauron ended/);
  clearCleanStop(run.runDir);

  // The stop commands reach the watcher: stop-clean with its grace period, stop-hard at once.
  process.env.SAURON_TEST_MEMBER_MS = "20000";
  try {
    await invoke("--sauron 1 a slow comparison");
    const live = state.active.runs[0];
    await until(() => live.procs.size > 0);
    const calls = [];
    const { stopClean, stop } = live.sauron;
    live.sauron.stopClean = (...args) => { calls.push(["stopClean", ...args]); stopClean.apply(live.sauron, args); };
    live.sauron.stop = () => { calls.push(["stop"]); stop.call(live.sauron); };
    await invoke("stop-clean --grace 7");
    assert.deepEqual(calls[0], ["stopClean", 7000, "stopped by user"]);
    await invoke("stop-hard");
    assert.deepEqual(calls.at(-1), ["stop"]);
    await until(() => live.finalized);
  } finally {
    delete process.env.SAURON_TEST_MEMBER_MS;
  }

  // A reworded repeat of a task already proposed is dropped; a different task is still taken (#244).
  const repeats = new Sauron({ run, swarm, ctx, state }, backup);
  const propose = async (task) => {
    ctx.modelRegistry.complete = async (...args) => {
      const message = await complete(...args);
      message.content[0].text = JSON.stringify([{ ...proposal, task }]);
      return message;
    };
    repeats.observe("member-1", "the archive audit was not executed", false);
    await repeats.inspect();
    return repeats.pending.length;
  };
  assert.equal(await propose("Execute the unexecuted archive audit of the vendor registry to search for expired seller records using the retained captures."), 1);
  assert.equal(await propose("Execute the archive audit of the vendor registry by reading the two cited leads to search for expired seller records using the retained captures."), 1, "the same task in other words is not queued again");
  assert.equal(await propose("Compare the two config parsers and report which one rejects duplicate keys."), 2);
  repeats.stop();
  ctx.modelRegistry.complete = complete;
  // Exercise Pi's real selector: the remembered choice precedes the session model.
  const { initTheme } = await jiti.import("@earendil-works/pi-coding-agent");
  initTheme("dark");
  ctx.modelRegistry.refresh = async () => ({ errors: new Map() });
  ctx.ui.custom = async (factory) => {
    const picker = factory({ requestRender() {} }, {}, {}, () => {});
    try {
      assert.equal(picker.currentModel, backup);
      assert.equal(picker.filteredModels[picker.selectedIndex].model, backup);
    } finally { picker.dispose(); }
    return undefined;
  };
  await invoke("--sauron 1 cancelled");
  assert.equal(state.active, undefined);
}
