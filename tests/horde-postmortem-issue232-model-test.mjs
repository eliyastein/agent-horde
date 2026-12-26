// #232: a run's model and thinking level are fixed at launch. A member spawned after the parent
// session switched model runs on the model the run recorded, the one its helpers use too.
// Doubles as the fake child: every member prints one line and stays alive.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti, DEPS, PI } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const usage = { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");

if (process.argv.includes("--mode")) {
  emit({ type: "agent_start" });
  // The canary answers late, so the other members spawn after the session's model has changed.
  await wait(process.env.PI_HORDE_NAME === "member-1" ? 600 : 0);
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "working" }], usage, stopReason: "stop" } });
  setInterval(() => {}, 1000);
} else {
  for (const key of ["PI_HORDE_MEMBER", "PI_HORDE_DIR", "PI_HORDE_NAME", "PI_HORDE_RUN"]) delete process.env[key];
  process.env.PI_HORDE_POSTMORTEM = "off";
  process.env.PI_HORDE_DELIVERABLE = "off";
  process.env.PI_HORDE_CANARY_MS = "5000";
  process.env.PI_HORDE_STALL_MS = "0";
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
  const mod = await jiti.import("../src/index.ts");

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-model-"));
  const hordeDir = path.join(cwd, ".horde");
  const commands = new Map();
  const pi = { registerTool: () => {}, registerCommand: (n, d) => commands.set(n, d), registerMessageRenderer: () => {}, on: () => {}, sendMessage: () => {} };
  mod.default(pi);
  const ui = { notify: () => {}, setWidget: () => {}, setStatus: () => {} };
  const ctx = { cwd, hasUI: false, ui, model: { provider: "first", id: "launch/model" }, thinkingLevel: "high", isProjectTrusted: () => true };
  const command = commands.get("agent-horde");

  await command.handler("--no-verifier 3 model probe", ctx);
  // The user switches the session's model and thinking level while the canary is still starting.
  ctx.model = { provider: "second", id: "later-model" };
  ctx.thinkingLevel = "low";

  const dir = path.join(hordeDir, "runs", fs.readdirSync(path.join(hordeDir, "runs"))[0]);
  const log = (name) => (fs.existsSync(path.join(dir, `${name}.log`)) ? fs.readFileSync(path.join(dir, `${name}.log`), "utf-8") : "");
  for (let i = 0; i < 80 && !/\[horde\] spawn:/.test(log("member-3")); i++) await wait(100);

  for (const name of ["member-1", "member-2", "member-3"]) {
    const spawn = log(name).split("\n").find((line) => line.startsWith("[horde] spawn:")) ?? "";
    assert.ok(spawn.includes('"--model","first/launch/model"'), `${name} runs on the launch model:\n${spawn}`);
    assert.ok(spawn.includes('"--thinking","high"'), `${name} runs at the launch thinking level:\n${spawn}`);
    assert.ok(!spawn.includes("second/later-model"), `${name} ignores the session's later model`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "MANIFEST.json"), "utf-8"));
  assert.equal(manifest.settings.model, "first/launch/model", "the manifest records the model the members ran on");

  await command.handler("stop-hard", ctx);
  for (let i = 0; i < 200 && !fs.existsSync(path.join(dir, "REPORT.md")); i++) await wait(100);
  assert.match(fs.readFileSync(path.join(dir, "REPORT.md"), "utf-8"), /^Model: first\/launch\/model$/m);

  fs.rmSync(cwd, { recursive: true, force: true });
  console.log("PASS: horde-postmortem-issue232-model-test");
  process.exit(0);
}
