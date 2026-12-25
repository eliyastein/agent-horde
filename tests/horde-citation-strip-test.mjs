// #143: objectively-wrong citations in a generated deliverable (a missing resource, a nonexistent
// path, or a V# at the wrong target/revision) are detected as blocking and struck from the prose,
// not carried as a soft advisory the deliverable keeps standing on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "./harness.mjs";

const jiti = createJiti(import.meta.url, { fsCache: false });
const citations = await jiti.import("../src/citations.ts");

// ---- stripCitations removes exactly the named tokens, leaving everything else intact -------------
{
  const text = "Support: F9 is confirmed by V280. See `recon/missing-zz9.md`. Also R9 and R90 and the V8 engine.";
  const { text: out, removed } = citations.stripCitations(text, ["V280", "R9", "recon/missing-zz9.md"]);
  assert.ok(out.includes("confirmed by [citation removed]."), "a citation that is part of a sentence leaves a neutral marker");
  assert.ok(!out.includes("V280"), "V280 struck");
  assert.ok(!out.includes("recon/missing-zz9.md"), "the nonexistent path struck");
  assert.ok(out.includes("R90"), "a word-boundary neighbour (R90) is not struck by the R9 token");
  assert.ok(out.includes("the V8 engine"), "an untargeted V# in prose is left alone");
  assert.deepEqual(removed.sort(), ["R9", "V280", "recon/missing-zz9.md"].sort());

  // The replacement marker carries no id or path, so recomputing detection over it does not re-flag.
  const second = citations.stripCitations(out, ["V280", "R9"]);
  assert.deepEqual(second.removed, [], "nothing left to strip after the first pass");
}

// ---- a citation that stands alone is removed with its punctuation, leaving no marker (#174) -------
{
  const strip = (text, ...tokens) => citations.stripCitations(text, tokens).text;
  assert.equal(strip("Full; V12 tested, reattested V13", "V12"), "Full; tested, reattested V13", "the hole #174 reported");
  assert.equal(strip("Supported by review (V280) and by the harness.", "V280"), "Supported by review and by the harness.", "its own parentheses go with it");
  assert.equal(strip("| F3 | full | V7, V8 |", "V7"), "| F3 | full | V8 |", "the first of a list");
  assert.equal(strip("| F3 | full | V7, V8 |", "V8"), "| F3 | full | V7 |", "the last of a list");
  assert.equal(strip("| F3 | full | V8 |", "V8"), "| F3 | full |  |", "a table cell of its own");
  assert.equal(strip("Reviews: V4, V5 and V6.", "V6"), "Reviews: V4, V5.", "a trailing 'and' item");
  assert.equal(strip("Harness (R9) ran twice.\nSee V70 and V7.", "V7"), "Harness (R9) ran twice.\nSee V70.", "V70 is not V7");
  assert.equal(strip("Confirmed by V4 and V5 against R90.", "V5"), "Confirmed by V4 and [citation removed] against R90.", "mid-sentence keeps the marker");
}

// ---- blockingCitations flags a missing resource and a nonexistent path, not the valid ones -------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "horde-cite-"));
  fs.mkdirSync(path.join(tmp, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "artifacts/present-zz9.md"), "# present\n");
  // id is undefined so no collaboration report is loaded; the review-citation path is covered by
  // horde-postmortem-issue9-test.mjs, which exercises the same reviewCitationIssues core.
  const run = { cwd: tmp, runDir: tmp, hordeDir: tmp, id: undefined };
  const resources = [{ id: 1 }];

  const text =
    "R1 holds the harness. Table in `artifacts/present-zz9.md` is sound. " +
    "Counts came from R9 and the sweep in `recon/missing-zz9.md`.";
  const blocking = citations.blockingCitations(run, text, resources, []);
  const tokens = blocking.map((b) => b.token).sort();
  assert.deepEqual(tokens, ["R9", "recon/missing-zz9.md"].sort(), "only the missing resource and the nonexistent path block");
  assert.ok(blocking.some((b) => b.message === "cites missing resource R9"));
  assert.ok(blocking.some((b) => b.message === "cites a path that does not exist: recon/missing-zz9.md"));

  // A deliverable with no bad citations blocks nothing.
  assert.deepEqual(citations.blockingCitations(run, "R1 holds the harness; see `artifacts/present-zz9.md`.", resources, []), []);

  // Only the id citation is strippable from prose; the nonexistent path is surfaced, not excised.
  const removable = citations.strippableCitations(blocking);
  assert.deepEqual(removable.map((i) => i.token), ["R9"], "a nonexistent path is not struck from prose");

  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- strippableCitations keeps topical external filenames in the prose (the #143 over-strip) -----
{
  const issues = [
    { token: "V280", message: "cites V280 next to F9, but V280 reviews A215" },
    { token: "R9", message: "cites missing resource R9" },
    { token: "ads.txt", message: "cites a path that does not exist: ads.txt" },
    { token: "sellers.json", message: "cites a path that does not exist: sellers.json" },
    { token: "recon/missing.md", message: "cites a path that does not exist: recon/missing.md" },
  ];
  assert.deepEqual(
    citations.strippableCitations(issues).map((i) => i.token),
    ["V280", "R9"],
    "ads.txt, sellers.json and other paths are topical references and must not be struck from the deliverable",
  );
}

console.log("ok horde-citation-strip-test");
