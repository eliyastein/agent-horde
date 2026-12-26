// #221: `/agent-horde --config=<file.json>` launches the run a JSON file describes, with a model
// and a workstream per member. This file doubles as the fake `pi --mode json` child: it records
// the model each member was started with.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti, DEPS, PI } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.argv.includes("--mode")) {
  const model = process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model") + 1] : "(none)";
  fs.appendFileSync(path.join(process.env.PI_HORDE_DIR, "spawned.log"), `${process.env.PI_HORDE_NAME} ${model}\n`);
  process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" } }) + "\n");
  await wait(100);
  process.exit(0);
} else {
  for (const key of ["PI_HORDE_MEMBER", "PI_HORDE_DIR", "PI_HORDE_NAME", "PI_HORDE_RUN"]) delete process.env[key];
  Object.assign(process.env, { PI_HORDE_CANARY_MS: "3000", PI_HORDE_CLEANUP: "off", PI_HORDE_POSTMORTEM: "off", PI_HORDE_DELIVERABLE: "off", PI_HORDE_REPAIR_ROUNDS: "0" });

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
  const { loadRunConfig } = await jiti.import("../src/config.ts");
  const { resumeRunArgs } = await jiti.import("../src/run/setup.ts");

  // ---- the flag ----------------------------------------------------------------------------
  assert.deepEqual(parseHordeArgs("--config=run.json"), { kind: "config", path: "run.json" });
  assert.deepEqual(parseHordeArgs("--config run.json --budget=2 --until-stop find the bug"),
    { kind: "config", path: "run.json", prompt: "find the bug", untilStop: true, budget: 2 });
  assert.deepEqual(parseHordeArgs("--dashboard=7000 --config=a/b.json"), { kind: "config", path: "a/b.json", dashboard: { port: 7000 } });
  for (const bad of ["--config", "--config=", "--config --budget=2"]) assert.match(parseHordeArgs(bad).error, /invalid --config/, bad);
  for (const bad of ["--config=x.json 4 prompt", "--config=x.json plan 4 a; b", "--config=x.json --continue", "--config=x.json status"]) {
    assert.match(parseHordeArgs(bad).error, /--config does not combine with/, bad);
  }
  for (const bad of ["4 --config=x.json prompt", "--continue --config=x.json", "plan --config=x.json 4 a; b", "plan 4 --config=x.json a; b"]) {
    assert.match(parseHordeArgs(bad).error, /--config goes first/, bad);
  }

  // ---- the file ----------------------------------------------------------------------------
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horde-config-"));
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
    return name;
  };
  const load = (value, cli = {}) => loadRunConfig(dir, { kind: "config", path: write("c.json", value), ...cli });
  const error = (value, cli) => load(value, cli).error ?? assert.fail(`expected an error for ${JSON.stringify(value)}`);

  assert.deepEqual(load({ prompt: " look around ", count: 3 }).args, { kind: "run", hordes: 1, count: 3, prompt: "look around" });
  assert.deepEqual(
    load({ prompt: "p", count: 2, dashboard: 7001, untilStop: true, budget: 1.5, contextCap: 90000, noVerifier: true }).args,
    { kind: "run", hordes: 1, count: 2, prompt: "p", dashboard: { port: 7001 }, noVerifier: true, untilStop: true, budget: 1.5, contextCap: 90000 },
  );
  assert.deepEqual(load({ prompt: "p", count: 1, dashboard: true }).args.dashboard, {});
  assert.equal("dashboard" in load({ prompt: "p", count: 1, dashboard: false, untilStop: false, noVerifier: false }).args, false);

  // members: the array sets the count, a model and a workstream per member
  const full = load({ prompt: "audit", members: [{ workstream: "auth" }, { model: "local/small" }, {}, { model: "api/big", workstream: "billing" }] }).args;
  assert.deepEqual(full, {
    kind: "run", hordes: 1, count: 4, prompt: "audit",
    plan: ["auth", "billing"], planOwners: [0, 3], memberModels: [undefined, "local/small", undefined, "api/big"],
  });
  assert.deepEqual(load({ prompt: "p", count: 3, members: [{ model: "a/b" }] }).args.memberModels, ["a/b", undefined, undefined], "count may exceed the listed members");
  assert.equal(load({ members: [{ workstream: "one" }, { workstream: "two" }] }).args.prompt, "one; two", "workstreams are the task when no prompt is given");
  assert.equal("memberModels" in load({ prompt: "p", members: [{}, {}] }).args, false);

  // the command line wins
  const cli = load({ prompt: "from file", count: 2, budget: 5, contextCap: 1000, dashboard: 7001 }, { prompt: "typed", budget: 2, contextCap: 50, dashboard: {}, untilStop: true, noVerifier: true }).args;
  assert.deepEqual(cli, { kind: "run", hordes: 1, count: 2, prompt: "typed", dashboard: {}, noVerifier: true, untilStop: true, budget: 2, contextCap: 50 });

  assert.match(error({ prompt: "p", count: 2, untilStop: "yes" }, { untilStop: true }), /"untilStop" must be true or false/, "a flag on the command line does not hide a wrong type in the file");

  // promptFile resolves beside the config file
  write("sub/task.md", "  the long task\n");
  write("sub/c.json", { promptFile: "task.md", count: 1 });
  assert.equal(loadRunConfig(dir, { kind: "config", path: "sub/c.json" }).args.prompt, "the long task");
  assert.equal(loadRunConfig("/nowhere", { kind: "config", path: path.join(dir, "sub/c.json") }).args.prompt, "the long task", "an absolute path works from any directory");
  write("sub/empty.md", "\n");

  // every malformed file is refused with the file and the reason
  assert.match(loadRunConfig(dir, { kind: "config", path: "missing.json" }).error, /could not read config .*missing\.json \(ENOENT/);
  assert.match(loadRunConfig(dir, { kind: "config", path: write("bad.json", "{ nope") }).error, /could not read config .*bad\.json \(/);
  assert.match(loadRunConfig(dir, { kind: "config", path: write("arr.json", "[]") }).error, /must hold one JSON object/);
  const cases = [
    [{ prompt: "p", count: 2, budjet: 1 }, /unknown key "budjet"; allowed keys are prompt, promptFile/],
    [{ prompt: "p", hordes: 2, count: 2 }, /"hordes" is not supported; a config file describes one horde/],
    [{ prompt: "p" }, /set "count", or list the members/],
    [{ prompt: "p", count: 0 }, /"count" must be a positive whole number/],
    [{ prompt: "p", count: 2.5 }, /"count" must be a positive whole number/],
    [{ prompt: "p", count: 13 }, /"count" must be at most 12, got 13/],
    [{ prompt: "p", count: 1, members: [{}, {}] }, /"members" has 2 entries but "count" is 1/],
    [{ prompt: "p", members: {} }, /"members" must be an array/],
    [{ prompt: "p", members: ["x"] }, /members\[0\] \(member-1\) must be an object/],
    [{ prompt: "p", members: [{}, { thinking: "high" }] }, /members\[1\] \(member-2\): unknown key "thinking"; allowed keys are model, workstream/],
    [{ prompt: "p", members: [{ model: "justid" }] }, /"model" must be provider\/id, got "justid"/],
    [{ prompt: "p", members: [{ model: 7 }] }, /"model" must be a non-empty string/],
    [{ prompt: "p", members: [{ workstream: " " }] }, /"workstream" must be a non-empty string/],
    [{ count: 2 }, /no prompt: set "prompt" or "promptFile"/],
    [{ prompt: "", count: 2 }, /"prompt" must be a non-empty string/],
    [{ prompt: "p", promptFile: "t.md", count: 2 }, /give "prompt" or "promptFile", not both/],
    [{ promptFile: "nope.md", count: 2 }, /could not read promptFile .*nope\.md/],
    [{ promptFile: "sub/empty.md", count: 2 }, /promptFile .*empty\.md is empty/],
    [{ prompt: "p", count: 2, budget: 0 }, /"budget" must be a positive number/],
    [{ prompt: "p", count: 2, budget: "4" }, /"budget" must be a positive number/],
    [{ prompt: "p", count: 2, contextCap: 1.5 }, /"contextCap" must be a positive whole number/],
    [{ prompt: "p", count: 2, dashboard: 70000 }, /"dashboard" must be true, false or a port/],
    [{ prompt: "p", count: 2, untilStop: "yes" }, /"untilStop" must be true or false/],
    [{ prompt: "p", count: 2, noVerifier: 1 }, /"noVerifier" must be true or false/],
  ];
  for (const [value, pattern] of cases) {
    const message = error(value);
    assert.match(message, pattern);
    assert.ok(message.startsWith(`config ${path.join(dir, "c.json")}: `), message);
  }

  // ---- a launch ------------------------------------------------------------------------------
  const mod = await jiti.import("../src/index.ts");
  const launch = async (cwd, line, known = ["local/small", "api/big"]) => {
    const commands = new Map();
    const notifications = [];
    const pi = { registerTool: () => {}, registerCommand: (n, d) => commands.set(n, d), registerMessageRenderer: () => {}, on: () => {}, sendMessage: () => {} };
    mod.default(pi);
    const ui = { notify: (t, l) => notifications.push(`${l}: ${t}`), setWidget: () => {}, setStatus: () => {} };
    const modelRegistry = { find: (provider, id) => (known.includes(`${provider}/${id}`) ? { provider, id } : undefined) };
    await commands.get("agent-horde").handler(line, { cwd, hasUI: false, ui, model: { provider: "base", id: "model" }, modelRegistry, thinkingLevel: undefined, isProjectTrusted: () => true });
    const runs = path.join(cwd, ".horde", "runs");
    const ids = fs.existsSync(runs) ? fs.readdirSync(runs).sort() : [];
    if (ids.length === 0) return { notifications };
    const runDir = path.join(runs, ids.at(-1));
    const events = () => fs.readFileSync(path.join(runDir, "events.jsonl"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (let i = 0; i < 200 && !events().some((e) => e.action === "run-end"); i++) await wait(100);
    assert.ok(events().some((e) => e.action === "run-end"), `the run finalized:\n${notifications.join("\n")}`);
    return { notifications, runDir, events: events(), read: (file) => fs.readFileSync(path.join(runDir, file), "utf-8") };
  };
  const spawned = (cwd) => Object.fromEntries(fs.readFileSync(path.join(cwd, ".horde", "spawned.log"), "utf-8").trim().split("\n").map((l) => l.split(" ")));

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-config-run-"));
  fs.writeFileSync(path.join(cwd, "run.json"), JSON.stringify({
    prompt: "audit the service", noVerifier: false,
    members: [{ workstream: "auth layer" }, { model: "local/small" }, { model: "api/big", workstream: "billing layer" }, {}],
  }));
  const run = await launch(cwd, "--config=run.json");
  assert.deepEqual(spawned(cwd), { "member-1": "base/model", "member-2": "local/small", "member-3": "api/big", "member-4": "base/model" },
    "each member starts on its own model, the rest on the run's");
  const start = run.events.find((e) => e.action === "run-start").payload;
  assert.deepEqual(start.memberModels, { "member-2": "local/small", "member-3": "api/big" });
  assert.equal(start.model, "base/model");
  assert.deepEqual(start.plan, ["auth layer", "billing layer"]);
  assert.match(start.roles[0], /^You own workstream 1 "auth layer"/);
  assert.match(start.roles[2], /^You own workstream 2 "billing layer"/);
  assert.equal(start.roles[1], "", "a member without a workstream is an ordinary member, not a second verifier");
  assert.match(start.roles[3], /^You are the verifier/, "the last member still verifies when it has no workstream");
  assert.equal(start.verifier, "member-4");
  assert.match(run.read("TASK.md"), /^Model: base\/model\nMember models: member-2 local\/small, member-3 api\/big \(the others use the run's model\)$/m);
  assert.match(run.read("REPORT.md"), /^Member models: member-2 local\/small, member-3 api\/big/m);
  assert.match(run.read("PLAN.md"), /layer 1 \(owner member-1\): auth layer\n- layer 2 \(owner member-3\): billing layer/);
  // each workstream's seeded idea is claimed by the member the file names, not dealt round-robin
  {
    const { seedRun } = await jiti.import("../src/run/setup.ts");
    const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
    const seedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-config-seed-"));
    const hordeDir = initHordeDir(seedCwd);
    const runDir = path.join(hordeDir, "runs", "20261226-000002");
    fs.mkdirSync(runDir, { recursive: true });
    await seedRun({ hordeDir, runDir, id: "20261226-000002", prompt: "p", count: 4, hordes: 1, plan: ["auth layer", "billing layer"], planOwners: [0, 2] });
    const ideas = fs.readFileSync(path.join(hordeDir, "IDEAS.md"), "utf-8");
    assert.match(ideas, /#1 auth layer +@member-1/, ideas);
    assert.match(ideas, /#2 billing layer +@member-3/, ideas);
  }

  // --continue keeps each member's model
  const resumed = resumeRunArgs(cwd, {});
  assert.deepEqual(resumed.args.memberModels, [undefined, "local/small", "api/big", undefined]);

  // when the last member owns a workstream, the last member without one verifies
  const cwd2 = fs.mkdtempSync(path.join(os.tmpdir(), "horde-config-run-"));
  fs.writeFileSync(path.join(cwd2, "run.json"), JSON.stringify({ members: [{ workstream: "a" }, {}, { workstream: "c" }] }));
  const run2 = await launch(cwd2, "--config=run.json --budget=3 typed prompt");
  const start2 = run2.events.find((e) => e.action === "run-start").payload;
  assert.equal(start2.verifier, "member-2");
  assert.match(start2.roles[2], /^You own workstream 2 "c"/);
  {
    const { unownedRoles } = await jiti.import("../src/run/setup.ts");
    const verifiers = (count, owners, noVerifier = false) => unownedRoles(count, owners, noVerifier).map((role) => (role.startsWith("You are the verifier") ? "v" : role === "" ? "-" : "?")).join("");
    assert.equal(verifiers(4, [0, 3]), "--v-", "the last member without a workstream, wherever it sits");
    assert.equal(verifiers(4, [0]), "---v");
    assert.equal(verifiers(3, [0, 1, 2]), "---", "every member owns a workstream: nobody verifies");
    assert.equal(verifiers(2, [0]), "--", "a run of two has no verifier");
    assert.equal(verifiers(4, [0], true), "----", "noVerifier");
  }
  assert.equal(start2.budget, 3);
  assert.equal(start2.memberModels, undefined);
  assert.match(run2.read("TASK.md"), /typed prompt/);
  assert.doesNotMatch(run2.read("TASK.md"), /Member models/);

  // an unknown model stops the launch before anything is spawned
  const cwd3 = fs.mkdtempSync(path.join(os.tmpdir(), "horde-config-run-"));
  fs.writeFileSync(path.join(cwd3, "run.json"), JSON.stringify({ prompt: "p", members: [{}, { model: "local/typo" }] }));
  const run3 = await launch(cwd3, "--config=run.json");
  assert.equal(run3.runDir, undefined, "no run directory was created");
  assert.deepEqual(run3.notifications, ["error: member-2: pi has no model local/typo; run pi --list-models for the provider/id values"]);
  const run4 = await launch(cwd3, "--config=absent.json");
  assert.match(run4.notifications[0], /^error: could not read config .*absent\.json/);

  console.log("PASS: horde-config-test");
  process.exit(0);
}
