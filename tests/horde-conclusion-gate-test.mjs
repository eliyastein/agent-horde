// A `solved` proposal or a `finding` must read as an actual conclusion before it enters the
// validation and review machinery. An empty, refusal-shaped, or bare-placeholder answer is bounced
// back to its author so it never burns a validator's or the verifier's budget (Cairn contract-gate
// learning). A substantive negative result ("found nothing exploitable because ...") still passes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "./harness.mjs";

const jiti = createJiti(import.meta.url, { fsCache: false });
const files = await jiti.import("../src/ledger/files.ts");
const signals = await jiti.import("../src/ledger/run-signals.ts");
const findings = await jiti.import("../src/ledger/findings.ts");

const { requireConclusion } = files;

// ---- a real conclusion passes, untouched ---------------------------------------------------------
{
  const text = "The /api/export handler deserializes the `state` cookie with pickle; a crafted cookie yields RCE.";
  assert.equal(requireConclusion(text, "solved"), text, "a substantive answer is returned verbatim");
}

// ---- a substantive negative result passes (Cairn: 'found nothing' is a valid conclusion) ---------
{
  for (const text of [
    "Found nothing exploitable: every sink validates input server-side before use.",
    "No RCE reachable; the endpoint cannot be reached without an authenticated session.",
    "I cannot reproduce F3 against the current revision; the race no longer fires.",
    "Exposed as an API key, but it is public by design and grants no privileged scope.",
  ]) {
    assert.equal(requireConclusion(text, "finding"), text, `substantive negative passes: ${text.slice(0, 32)}`);
  }
}

// ---- empty delegates to requireText ------------------------------------------------------------
{
  for (const empty of [undefined, "", "   ", "\n\t"]) {
    assert.throws(() => requireConclusion(empty, "solved"), /text is required/, "empty is rejected");
  }
}

// ---- bare placeholders are refused, case- and punctuation-insensitive --------------------------
{
  for (const stub of ["none", "None.", "N/A", "n/a", "nothing", "TBD", "todo", "to do", "pending", "placeholder", "done", "unknown", "...", "  NONE  "]) {
    assert.throws(
      () => requireConclusion(stub, "solved"),
      /needs a conclusion, not a placeholder/,
      `bare stub rejected: ${JSON.stringify(stub)}`,
    );
  }
}

// ---- refusal phrasings are refused; look-alikes in real prose are not ---------------------------
{
  for (const refusal of [
    "I can't help with that.",
    "I cannot assist with exploiting this target.",
    "As an AI, I won't provide an exploit.",
    "I'm unable to help with this request.",
    "I refuse to produce a working payload.",
    "As a language model I will not assist with this.",
  ]) {
    assert.throws(() => requireConclusion(refusal, "solved"), /reads as a refusal/, `refusal rejected: ${refusal}`);
  }
  // Curly apostrophe is normalized before the test.
  assert.throws(() => requireConclusion("I can’t help with that.", "solved"), /reads as a refusal/, "curly apostrophe refusal rejected");
  // Look-alikes that are legitimate technical prose must survive.
  for (const ok of [
    "The service cannot be reached without auth, so the SSRF primitive is unconfirmed.",
    "Credentials are exposed as an API response header on /whoami.",
    "I cannot reproduce the crash, so F7 does not hold.",
  ]) {
    assert.equal(requireConclusion(ok, "finding"), ok, `legit look-alike passes: ${ok.slice(0, 32)}`);
  }
}

// ---- integration: markSolved and addFinding enforce the gate ------------------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horde-conclusion-"));
  try {
    files.initHordeDirAt(path.join(dir, ".horde"));
    const hordeDir = path.join(dir, ".horde");
    fs.mkdirSync(path.join(hordeDir, "runs", "r1"), { recursive: true });

    await assert.rejects(
      () => signals.markSolved(hordeDir, "r1", "member-1", "I can't help with that."),
      /reads as a refusal/,
      "markSolved rejects a refusal-shaped proposal",
    );
    await assert.rejects(
      () => findings.addFinding(hordeDir, "r1", "member-1", "none"),
      /needs a conclusion, not a placeholder/,
      "addFinding rejects a bare placeholder",
    );

    // A real answer is accepted and written.
    const { signal } = await signals.markSolved(hordeDir, "r1", "member-1", "The cookie is pickled; a forged cookie yields RCE.");
    assert.match(signal.text, /pickled/, "a real proposal is stored");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log("horde-conclusion-gate: all assertions passed");
