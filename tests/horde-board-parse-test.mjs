import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "./harness.mjs";

const jiti = createJiti(import.meta.url, { fsCache: false });
const ledger = {
  ...(await jiti.import("../src/ledger/board.ts")),
  ...(await jiti.import("../src/ledger/files.ts")),
};
const prompt = await jiti.import("../src/prompt.ts");

const fixture = [
  "# Board",
  "",
  "### 00:00:01 parent",
  "before any run",
  "",
  "## Run 20260913-010151 (2026-09-13 01:01:51): first prompt",
  "",
  "### 01:01:55 member-2",
  "line one",
  "\\## escaped heading",
  "",
  "line after blank",
  "",
  "## Run 20260913-010341 (2026-09-13 01:03:41): second prompt",
  "",
  "### 01:03:55 member-1",
  "truncated last entry",
].join("\n");
const entries = ledger.parseBoard(fixture);
assert.equal(entries.length, 3);
assert.deepEqual(entries[0], { runId: "", time: "00:00:01", author: "parent", text: "before any run" });
assert.deepEqual(entries[1], {
  runId: "20260913-010151",
  time: "01:01:55",
  author: "member-2",
  text: "line one\n## escaped heading\n\nline after blank",
});
assert.deepEqual(entries[2], {
  runId: "20260913-010341", time: "01:03:55", author: "member-1", text: "truncated last entry",
});
assert.deepEqual(ledger.parseBoard(""), []);
assert.deepEqual(ledger.parseBoard("# Board\n\n## Run X (now): p\n"), []);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "horde-board-parse-"));
const tmpHorde = ledger.initHordeDir(tmp);
await ledger.appendRunHeading(tmpHorde, "20260913-010341", "p");
await ledger.postBoard(tmpHorde, "member-2", "hello");
const real = ledger.listBoard(tmpHorde);
assert.equal(real.length, 1);
assert.equal(real[0].runId, "20260913-010341");
assert.equal(real[0].author, "member-2");
assert.deepEqual(ledger.listBoard("/nonexistent/.horde"), []);
fs.rmSync(tmp, { recursive: true, force: true });

const task = prompt.taskMarkdown({
  id: "20260913-010341", prompt: "evaluate\nthe thing", count: 3,
  model: "deepseek/deepseek-v4-flash", thinkingLevel: "medium", startedAt: Date.parse("2026-09-13T01:03:41"),
});
assert.deepEqual(prompt.parseTaskMarkdown(task), {
  id: "20260913-010341",
  started: "2026-09-13 01:03:41",
  count: 3,
  model: "deepseek/deepseek-v4-flash",
  thinking: "medium",
  hash: "32ee2e468f30",
  prompt: "evaluate\nthe thing",
});
assert.deepEqual(prompt.parseTaskMarkdown(""), { prompt: "" });
assert.match(task, /^Context cap: none$/m);
assert.doesNotMatch(task, /^Repair caps:/m, "no repair line when the caller names no caps");
const repairTask = prompt.taskMarkdown({ id: "R3", prompt: "p", count: 2, startedAt: 0, repairCaps: { tokens: 40000, ms: 60000, turns: 40 } });
assert.match(repairTask, /^Budget: none$/m);
assert.match(
  repairTask,
  /^Repair caps: each wind-down repair attempt gets at least 40000 input\+output tokens and 60s, at most 40 turns, is asked to wrap up about three turns before its allowance, and is stopped at it$/m,
  "an unbudgeted run still states the caps a repair is stopped at (#173)",
);
assert.equal(prompt.parseTaskMarkdown(repairTask).prompt, "p", "the extra header line does not leak into the prompt");
const cappedTask = prompt.taskMarkdown({ id: "R2", prompt: "p", count: 2, startedAt: 0, budget: 3, contextCap: 100000 });
assert.match(cappedTask, /^Context cap: 100000 tokens \(members compact their context once it passes this size\)$/m);
assert.equal(prompt.parseTaskMarkdown(cappedTask).budget, 3);
assert.equal(prompt.parseReportOutcome("# Run report\n\n## Diagnosis\n\n- outcome: stopped-clean\n- canary: ok\n"), "stopped-clean");
assert.equal(prompt.parseReportOutcome("no outcome here"), undefined);
console.log("PASS: horde-board-parse-test");
