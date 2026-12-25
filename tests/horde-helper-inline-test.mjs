// #150 item 2: the deliverable and post-mortem helpers are handed frozen files whose content does
// not change, so each should be inlined into the prompt rather than read back one tool call at a
// time. embedFiles inlines small files verbatim and leaves only absent/oversized files for the
// read tool.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
const { embedFiles, deliverableTask, deliverableCorrectionTask } = await jiti.import("../src/run/synthesis.ts");
const { acceptCorrection } = await jiti.import("../src/run/finalize.ts");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horde-inline-"));
try {
  const small = path.join(dir, "FINDINGS.md");
  const big = path.join(dir, "COLLABORATION.md");
  const empty = path.join(dir, "CLAIMS.md");
  const absent = path.join(dir, "ANSWER.md");
  fs.writeFileSync(small, "# Findings\n\nF1: the loader trusts the header.\n");
  fs.writeFileSync(big, "x".repeat(70_000));
  fs.writeFileSync(empty, "   \n");

  const { chunks, readInstead } = embedFiles([small, big, empty, absent]);

  const joined = chunks.join("\n");
  assert.match(joined, /the loader trusts the header/, "a small file is inlined verbatim");
  assert.match(joined, new RegExp(`===== ${small.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} =====`), "the inlined chunk is labelled with its path");
  assert.ok(readInstead.includes(big), "a file past the per-file cap is left for the read tool");
  assert.ok(!chunks.some((c) => c.includes("xxxxx")), "the oversized file is not inlined");
  assert.ok(!readInstead.includes(empty) && !joined.includes("CLAIMS.md"), "an empty file is neither inlined nor read");
  assert.ok(!readInstead.includes(absent), "an absent file is skipped, not queued for the read tool");

  // Total-cap: many medium files stop inlining once the budget is spent, the rest fall back to read.
  const mediums = [];
  for (let i = 0; i < 8; i++) {
    const p = path.join(dir, `M${i}.md`);
    fs.writeFileSync(p, "y".repeat(50_000));
    mediums.push(p);
  }
  const bulk = embedFiles(mediums);
  assert.ok(bulk.chunks.length > 0 && bulk.readInstead.length > 0, "the total cap splits a large set between inline and read");
  assert.equal(bulk.chunks.length + bulk.readInstead.length, mediums.length, "every medium file is accounted for");

  // The deliverable prompt no longer tells the helper to read the inlined files.
  const task = deliverableTask({ id: "R1", prompt: "audit the loader", runDir: dir, hordeDir: dir });
  assert.match(task, /do not re-read a file that appears inline/, "the prompt is inline-aware");
  assert.doesNotMatch(task, /Read these with the read tool:/, "the old read-each-file instruction is gone");

  // #174: the one correction pass names each wrong citation and carries the draft to correct.
  const correction = deliverableCorrectionTask({ id: "R1", prompt: "audit the loader", runDir: dir, hordeDir: dir }, "# Loader audit\n\nF1 holds (V9).", ["DELIVERABLE.md cites V9 for F1, but V9 reviews F2"]);
  assert.match(correction, /^The deliverable you wrote for horde run R1 has citations that are objectively wrong:\n\n- DELIVERABLE\.md cites V9 for F1, but V9 reviews F2\n/);
  assert.match(correction, /Return the complete deliverable with only those citations corrected/);
  assert.match(correction, /Change nothing else/);
  assert.ok(
    correction.endsWith("\n===== DELIVERABLE.md as written =====\n# Loader audit\n\nF1 holds (V9).\n===== end of DELIVERABLE.md as written ====="),
    "the draft is carried verbatim between markers, so text the helper appends after it is not read as part of it",
  );
  assert.match(correction, /The markers, and anything\nafter the second one, are not part of it\./);

  // The corrected text replaces the draft only when it fixed something and is still the whole document.
  const draft = "x".repeat(1000);
  assert.equal(acceptCorrection(draft, "y".repeat(990), 3, 1), true);
  assert.equal(acceptCorrection(draft, "y".repeat(990), 3, 0), true);
  assert.equal(acceptCorrection(draft, "y".repeat(990), 3, 3), false, "a pass that fixed nothing is dropped");
  assert.equal(acceptCorrection(draft, "y".repeat(990), 3, 4), false, "a pass that added wrong citations is dropped");
  assert.equal(acceptCorrection(draft, "y".repeat(799), 3, 0), false, "a truncated or summarized rewrite is dropped");
  assert.equal(acceptCorrection(draft, "y".repeat(800), 3, 0), true);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: horde-helper-inline-test");
