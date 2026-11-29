// #37 P1 semantic dedup: filing a finding that cites the same strong entities as an existing one
// under a different concern surfaces an advisory to extend it, rather than silently splitting the
// evidence. Same-concern overlap stays with duplicate detection; unrelated findings are not flagged.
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
const { initHordeDir } = await jiti.import("../src/ledger/files.ts");
const board = await jiti.import("../src/ledger/board.ts");
const findings = await jiti.import("../src/ledger/findings.ts");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "horde-overlap-"));
const hordeDir = initHordeDir(cwd);
const runId = "20261128-120000";
await board.appendRunHeading(hordeDir, runId, "overlap fixture");

let n = 0;
const file = (author, text, concern) =>
  findings.addFinding(hordeDir, runId, author, text, { support: "sourced", concern, concernDef: `component ${++n}`, concernNew: true });

const host = "admin.example.com";
const url = `https://${host}/login`;
const ip = "10.0.0.5";

const f1 = await file("member-1", `The login portal at ${url} trusts the forwarded host header\nseen at ${ip}`, "portal-auth");
assert.equal(f1.overlapAdvisory, undefined, "the first finding overlaps nothing");

// A different concern citing the same URL and IP: flagged, naming F1 and the shared entities.
const f2 = await file("member-2", `Command injection reachable from ${url}; the box answers on ${ip}`, "portal-rce");
assert.ok(f2.overlapAdvisory, "a cross-concern overlap is surfaced");
assert.match(f2.overlapAdvisory, new RegExp(`F${f1.finding.id}`), "the advisory names the overlapping finding");
assert.match(f2.overlapAdvisory, /concern=portal-auth/, "and its concern");
assert.match(f2.overlapAdvisory, new RegExp(`delta=#F${f1.finding.id}`), "and suggests extending it");
assert.ok(/admin\.example\.com|10\.0\.0\.5/.test(f2.overlapAdvisory), "and cites a shared entity");

// The same host but a different endpoint shares only the hostname (one anchor): not enough signal.
const f3 = await file("member-3", `A stored XSS renders unescaped output at https://${host}/search`, "portal-xss");
assert.equal(f3.overlapAdvisory, undefined, "sharing only the host, not the endpoint, does not trip the advisory");

// A finding with no shared strong entities is not flagged.
const f4 = await file("member-1", "The metrics exporter at https://metrics.internal:9090/stats leaks token counts\nhost 192.168.9.9", "metrics-leak");
assert.equal(f4.overlapAdvisory, undefined, "an unrelated finding is not flagged");

// A delta bypasses the advisory: it is meant to extend, not duplicate.
const delta = await findings.addFinding(hordeDir, runId, "member-2", `More at ${url} on ${ip}: the same chain reaches a second sink`, { support: "sourced", concern: "portal-rce", deltaOf: f2.finding.id });
assert.equal(delta.overlapAdvisory, undefined, "a declared delta is not advised to become a delta");

console.log("PASS: horde-overlap-advisory-test");
