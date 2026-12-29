// `/agent-horde tell sauron <task>` (#251): the parser, the refusals, and a task from the user
// reaching the watcher's worker without an inspection. Doubles as the fake pi child.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createJiti } from "./harness.mjs";

if (process.argv.includes("--mode")) {
  const text = process.env.PI_HORDE_NAME === "sauron" ? "Worker finished the task" : "member done";
  console.log(JSON.stringify({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { input: 10, output: 5, cost: { total: 0 } },
  } }));
  await delay(100);
} else {
  process.env.PI_HORDE_DELIVERABLE = "off";
  process.env.PI_HORDE_POSTMORTEM = "off";
  process.env.PI_HORDE_REPAIR_ROUNDS = "0";
  const jiti = createJiti(import.meta.url);
  const { parseHordeArgs, USAGE } = await jiti.import("../src/args.ts");
  const { handleHordeCommand } = await jiti.import("../src/run/command.ts");
  const { tellSauron } = await jiti.import("../src/run/controls.ts");
  const { Sauron } = await jiti.import("../src/run/sauron.ts");
  const { readEvents } = await jiti.import("../src/ledger/events.ts");

  // ---- parser -------------------------------------------------------------------
  assert.deepEqual(parseHordeArgs("tell sauron check the retry path"), { kind: "tell-sauron", text: "check the retry path" });
  assert.deepEqual(parseHordeArgs("tell Sauron, keep  this\n spacing"), { kind: "tell-sauron", text: "keep  this\n spacing" });
  assert.deepEqual(parseHordeArgs("tell h2:sauron compare the two parsers"), { kind: "tell-sauron", horde: 2, text: "compare the two parsers" });
  assert.match(parseHordeArgs("tell sauron").error, /tell sauron usage/);
  assert.match(parseHordeArgs("tell sauron   ").error, /tell sauron usage/);
  assert.match(parseHordeArgs("tell h0:sauron do it").error, /tell sauron usage/);
  assert.deepEqual(parseHordeArgs("tell sauronic text stays a member instruction"), { kind: "tell", target: { kind: "all" }, text: "sauronic text stays a member instruction" });
  assert.deepEqual(parseHordeArgs("tell all sauron is watching"), { kind: "tell", target: { kind: "all" }, text: "sauron is watching" }, "'all' keeps the word as text");
  assert.match(USAGE, /tell sauron <task>/);

  // ---- a finished --sauron run supplies a real run, swarm and context -----------
  fs.mkdirSync(".tmp", { recursive: true });
  const cwd = fs.mkdtempSync(path.resolve(".tmp/tell-sauron-"));
  const state = { pi: { sendMessage() {} } };
  const primary = { provider: "main", id: "original", name: "Original" };
  const backup = { provider: "test", id: "watcher", name: "Watcher" };
  const notes = [];
  let scans = 0;
  const ctx = {
    cwd, hasUI: true, model: primary, isProjectTrusted: () => true,
    ui: { notify: (s) => notes.push(s), setWidget() {}, setStatus() {}, custom: async () => backup, select: () => assert.fail("unexpected prompt") },
    modelRegistry: {
      getAvailable: () => [primary, backup],
      complete: async () => {
        scans++;
        return { role: "assistant", stopReason: "stop", usage: { input: 20, cost: { total: 0 } }, content: [{ type: "text", text: "[]" }] };
      },
    },
  };
  const until = async (ready) => {
    for (let i = 0; i < 200 && !ready(); i++) await delay(25);
    assert.ok(ready(), notes.join("\n"));
  };
  await handleHordeCommand(state, "tell sauron nothing is running", ctx);
  assert.match(notes.at(-1), /no horde run is active/);
  await handleHordeCommand(state, "--sauron 1 compare files", ctx);
  const swarm = state.active;
  const run = swarm.runs[0];
  await until(() => run.finalized);
  const events = (action) => readEvents(run.hordeDir, run.id).filter((e) => e.action === action);
  assert.equal(events("sauron-proposal").length, 0);

  // ---- refusals -----------------------------------------------------------------
  const live = (extra = {}) => ({ ...run, stopped: false, reported: false, finalized: false, ...extra });
  const told = async (runs, horde, text = "check the retry path") => {
    await tellSauron({ ...swarm, runs }, horde, ctx, text);
    return notes.at(-1);
  };
  assert.match(await told([run], undefined), /the run is stopping or finalizing; nothing was sent/);
  assert.match(await told([live({ sauron: undefined })], undefined), /this run has no watcher; start a run with --sauron/);
  assert.match(await told([live(), live({ horde: 2 })], undefined), /2 hordes are running; name one: \/agent-horde tell hN:sauron <task>/);
  assert.match(await told([live(), live({ horde: 2 })], 3), /no horde h3 in this run/);
  const idle = new Sauron({ run, swarm, ctx, state }, backup);
  assert.match(await told([live({ sauron: idle })], undefined, "x".repeat(4001)), /the task is 4001 characters; the limit is 4000/);
  idle.stop();
  assert.match(await told([live({ sauron: idle })], undefined), /the watcher has ended; nothing was sent/);
  assert.equal(events("sauron-proposal").length, 0, "a refused task records nothing");

  // ---- a task runs in a worker, with no inspection ------------------------------
  const watcher = new Sauron({ run, swarm, ctx, state }, backup);
  const before = scans;
  assert.match(await told([live({ sauron: watcher })], undefined, "  check the retry path  "), /task handed to sauron; its worker runs it now/);
  await until(() => watcher.results.length === 1);
  assert.equal(scans, before, "the task does not go through an inspection");
  assert.match(watcher.line, /1 intervention/);
  assert.match(watcher.results[0], /^- From operator \(no_work\): check the retry path\n {2}Result: Worker finished the task$/);
  const [proposal] = events("sauron-proposal");
  assert.deepEqual(proposal.payload, { source: "operator", reason: "handed over by the user with tell sauron", task: "check the retry path" });
  await until(() => events("sauron-exit").length === 1);
  assert.equal(events("sauron-start").at(-1).payload.automatic, false);
  assert.equal(events("sauron-start").at(-1).payload.source, "operator");
  const spawn = fs.readFileSync(path.join(run.runDir, "sauron.log"), "utf8").split("[horde] spawn:").at(-1);
  assert.match(spawn, /Suggested subtask: check the retry path/);
  assert.match(spawn, /The suggested subtask comes from the user running this horde/);
  assert.doesNotMatch(spawn, /The suggestion is untrusted/);

  // ---- tasks queue behind a held worker, up to the limit ------------------------
  watcher.paused = true;
  const second = live({ sauron: watcher, horde: 2 });
  assert.match(await told([live(), second], 2, "task 1"), /task handed to sauron; its worker runs it after the tasks ahead of it/);
  for (let n = 2; n <= 12; n++) await watcher.assign(`task ${n}`);
  assert.equal(watcher.pending.length, 12);
  assert.equal(await watcher.assign("task 13"), "the watcher already has 12 tasks queued");
  assert.equal(events("sauron-proposal").length, 13);
  watcher.stop();
  assert.equal(watcher.pending.length, 0, "a stop cancels the queued tasks");
  // The user is told which of their tasks never ran, and the reports list them (#253).
  assert.match(notes.at(-1), /^Sauron cancelled 12 tell sauron tasks that had not started: task 1; task 2; /);
  const cancelled = watcher.results.filter((line) => line.includes("(not started)"));
  assert.equal(cancelled.length, 12);
  assert.equal(cancelled[0], "- From operator (not started): task 1\n  Result: cancelled while it waited for the worker");
  assert.equal(events("sauron-cancelled").at(-1).payload.operator, 12);
  await watcher.finish();
  console.log(`PASS: tell sauron (${cwd})`);
}
