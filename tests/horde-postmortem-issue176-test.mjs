// Regression for issue #176: claiming a resource whose note names a listening port without a
// cleanup command returns a receipt that asks for one, so the server is torn down at finalize. A
// claim with a cleanup, or with no port in its note, carries no such note. A later claim whose note
// names a port another resource already owns is pointed at that owner to reuse or reclaim.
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
const files = await jiti.import("../src/ledger/files.ts");
const board = await jiti.import("../src/ledger/board.ts");
const actions = await jiti.import("../src/tool/actions.ts");

fs.mkdirSync(".tmp", { recursive: true });
const cwd = fs.mkdtempSync(path.resolve(".tmp/horde-issue176-"));
const hordeDir = files.initHordeDir(cwd);
const runId = "20261214-110000";
fs.mkdirSync(path.join(hordeDir, "runs", runId, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(hordeDir, "runs", runId, "TASK.md"), "Members: 2\n");
await board.appendRunHeading(hordeDir, runId, "issue 176 fixture");
const claim = async (params) =>
  (await actions.runHordeAction(hordeDir, "member-1", { action: "resource", ...params }, runId, { attempt: "a1", requestId: `r-${Math.random()}` })).text;
const ASKS = /names a listening port but R\d+ has no cleanup\. Claim it again with cleanup=/;

assert.match(await claim({ name: "nav lab", note: "Server on 127.0.0.1:8991 host-routed for a/b" }), ASKS, "host:port without cleanup");
assert.match(await claim({ name: "cdp lab", note: "driver launches headless Chrome (port 9561)" }), ASKS, "'port N' without cleanup");
assert.match(await claim({ name: "v6 lab", note: "listens on [::1]:8080" }), ASKS, "bracketed IPv6 host");
assert.doesNotMatch(await claim({ name: "torn lab", note: "Server on 127.0.0.1:8992", cleanup: "docker rm -f torn-lab" }), ASKS, "a cleanup is registered");
assert.doesNotMatch(await claim({ name: "corpus", note: "40 cases at artifacts/cases.json, built 12:30" }), ASKS, "no port in the note");

// A later claim naming a port an existing resource already owns is pointed at that owner. The
// "cdp lab" above (R2) names port 9561.
const collide = await claim({ name: "second cdp lab", note: "also on port 9561, fresh browser" });
assert.match(collide, /R2 \(member-1\) already names port 9561; reuse or reclaim it/, "names the port's existing owner");
const fresh = await claim({ name: "unique lab", note: "server on port 7777" });
assert.doesNotMatch(fresh, /already names port/, "a port no one else owns raises no collision note");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("PASS: issue 176 port-binding resource without cleanup is asked for one");
