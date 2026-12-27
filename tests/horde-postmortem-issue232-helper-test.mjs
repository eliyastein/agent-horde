// #232: a deliverable or post-mortem helper that fails is recorded as failed, not as written, and
// a helper's timeout grows with what was inlined for it. Doubles as the fake child: the member
// prints a line and exits; the deliverable helper dies with a connection error; the post-mortem
// helper answers, unless POSTMORTEM_FAILS is set.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti, DEPS, PI } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.argv.includes("--tools")) {
  const session = process.argv[process.argv.indexOf("--session-dir") + 1];
  if (session.endsWith("deliverable-sessions") || process.env.POSTMORTEM_FAILS) {
    process.stderr.write("Connection error.: connect ECONNREFUSED 127.0.0.1:1\n");
    process.exit(1);
  }
  const task = fs.readFileSync(0, "utf8");
  const inArgs = process.argv.some((arg) => arg.includes("included verbatim"));
  if (inArgs || !task.includes("included verbatim")) {
    process.stderr.write(`the task was not on stdin alone (in args: ${inArgs}, stdin: ${task.length})\n`);
    process.exit(1);
  }
  process.stdout.write("## Verdict\n\nfine\n\n## What worked\n\nnothing to report\n");
  process.exit(0);
} else if (process.argv.includes("--mode")) {
  process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" } }) + "\n");
  await wait(100);
  process.exit(0);
} else {
  for (const key of ["PI_HORDE_MEMBER", "PI_HORDE_DIR", "PI_HORDE_NAME", "PI_HORDE_RUN", "PI_HORDE_POSTMORTEM", "PI_HORDE_DELIVERABLE", "PI_HORDE_POSTMORTEM_MS"]) delete process.env[key];
  process.env.PI_HORDE_CANARY_MS = "3000";
  process.env.PI_HORDE_CLEANUP = "off";

  const jiti = createJiti(import.meta.url, {
    fsCache: false,
    alias: {
      "@earendil-works/pi-coding-agent": PI,
      "@earendil-works/pi-ai": `${DEPS}/@earendil-works/pi-ai`,
      "@earendil-works/pi-tui": `${DEPS}/@earendil-works/pi-tui`,
      typebox: `${DEPS}/typebox/build/index.mjs`,
    },
  });

  // ---- the timeout follows what was inlined ---------------------------------------------
  const { helperTimeoutMs } = await jiti.import("../src/run/synthesis.ts");
  assert.equal(helperTimeoutMs(0), 300_000, "a small task keeps the base");
  assert.equal(helperTimeoutMs(100_000), 300_000);
  assert.equal(helperTimeoutMs(250_000), 750_000, "250k inlined characters get two and a half times the base");
  process.env.PI_HORDE_POSTMORTEM_MS = "120000";
  assert.equal(helperTimeoutMs(250_000), 300_000, "a value named in the environment is flat (the base was read at load)");
  delete process.env.PI_HORDE_POSTMORTEM_MS;

  // ---- a large task reaches the child on stdin, and an early exit is not a crash ------------
  const { execPi } = await jiti.import("../src/member.ts");
  const input = "é".repeat(2_000_000);
  const run = (script, extra) => execPi({ command: process.execPath, args: ["-e", script] }, { cwd: os.tmpdir(), env: process.env, timeoutMs: 20_000, signal: new AbortController().signal, ...extra });
  const count = 'let n = 0; process.stdin.setEncoding("utf8").on("data", (d) => { n += d.length; }).on("end", () => console.log(n));';
  assert.equal((await run(count, { input })).stdout.trim(), String(input.length));
  assert.equal((await run(count, {})).stdout.trim(), "0", "without input the child sees an empty stdin");
  const early = await run('console.error("no model"); process.exit(3)', { input });
  assert.equal(early.code, 3);
  assert.match(early.stderr, /no model/);

  const mod = await jiti.import("../src/index.ts");
  const launch = async (name) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `horde-helper-${name}-`));
    const commands = new Map();
    const notifications = [];
    const pi = { registerTool: () => {}, registerCommand: (n, d) => commands.set(n, d), registerMessageRenderer: () => {}, on: () => {}, sendMessage: () => {} };
    mod.default(pi);
    const ui = { notify: (t, l) => notifications.push(`${l}: ${t}`), setWidget: () => {}, setStatus: () => {} };
    await commands.get("agent-horde").handler("1 helper probe", { cwd, hasUI: false, ui, model: undefined, thinkingLevel: undefined, isProjectTrusted: () => true });
    const runs = path.join(cwd, ".horde", "runs");
    const dir = path.join(runs, fs.readdirSync(runs)[0]);
    const events = () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (let i = 0; i < 150 && !events().some((e) => e.action === "run-end"); i++) await wait(100);
    assert.ok(events().some((e) => e.action === "run-end"), `the run finalized:\n${notifications.join("\n")}`);
    const phaseEnd = (phase) => events().find((e) => e.action === "phase-end" && e.payload.phase === phase).payload;
    return { dir, notifications, phaseEnd, read: (file) => fs.readFileSync(path.join(dir, file), "utf-8") };
  };

  // ---- a failed deliverable is not a deliverable ------------------------------------------
  const a = await launch("deliverable");
  const failure = "deliverable agent failed (code 1): Connection error.: connect ECONNREFUSED 127.0.0.1:1";
  assert.deepEqual(a.phaseEnd("deliverable"), { phase: "deliverable", written: false, error: failure });
  assert.equal(a.read("DELIVERABLE.md"), `${failure}\n`, "the file holds the failure line and nothing dressed up as a deliverable");
  const report = a.read("REPORT.md");
  assert.match(report, /^- deliverable: not written \(deliverable agent failed \(code 1\): Connection error/m);
  assert.doesNotMatch(report, /merged task deliverable/);
  assert.deepEqual(a.phaseEnd("post-mortem"), { phase: "post-mortem", written: true }, "a helper that answered is still recorded as written");
  assert.match(a.read("POSTMORTEM.md"), /nothing to report/);

  // ---- a failed post-mortem is recorded as failed -----------------------------------------
  process.env.POSTMORTEM_FAILS = "1";
  const b = await launch("postmortem");
  delete process.env.POSTMORTEM_FAILS;
  const end = b.phaseEnd("post-mortem");
  assert.equal(end.written, false);
  assert.match(end.error, /^post-mortem agent failed \(code 1\): Connection error/);

  // ---- with no post-mortem at all, the report still says the deliverable failed ------------
  process.env.PI_HORDE_POSTMORTEM = "off";
  const c = await launch("alone");
  delete process.env.PI_HORDE_POSTMORTEM;
  assert.match(c.read("REPORT.md"), /^- deliverable: not written \(deliverable agent failed/m);

  console.log("PASS: horde-postmortem-issue232-helper-test");
  process.exit(0);
}
