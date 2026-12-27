import * as fs from "node:fs";
import * as path from "node:path";
import {
  blockingCitations,
  generatedArtifactWarnings,
  ledgerCitationWarnings,
  reportConsistencyWarnings,
  resourceCitations,
  resourceCitingMembers,
  strippableCitations,
  stripCitations,
} from "../citations.js";
import { errorMessage, oneLine } from "../format.js";
import { clearOrphanedBlockers, freezeAcceptance } from "../collaboration-report.js";
import { lastBoardPostsByMember, lateBoardPosts, postBoard } from "../ledger/board.js";
import { listClaims, markClaimsUnverified } from "../ledger/claims.js";
import type { ClaimEntry } from "../ledger/claims.js";
import { collaborationState } from "../ledger/collaboration.js";
import { readEvents } from "../ledger/events.js";
import type { HordeEvent } from "../ledger/events.js";
import { absorbedIdeaCreations, ideaCreationCount, solvedConfirmations } from "../ledger/event-metrics.js";
import { clusterFindings } from "../ledger/clusters.js";
import { listFacts } from "../ledger/facts.js";
import type { FactEntry } from "../ledger/facts.js";
import { readHordeFile } from "../ledger/files.js";
import { answerObjectionFor, listFindingsForRun, parseFindings } from "../ledger/findings.js";
import type { FindingEntry } from "../ledger/findings.js";
import { countIdeas, parseIdeas, reconcileOwnedIdeas } from "../ledger/ideas.js";
import type { Idea } from "../ledger/ideas.js";
import { listResources, pendingCleanups, readRunResources } from "../ledger/resources.js";
import type { PendingCleanup } from "../ledger/resources.js";
import { archiveSolved, clearCleanStop, clearSolved, readSolvedState, resolveSolvedState, validatedStatus, writeAnswer } from "../ledger/run-signals.js";
import type { SolvedSignal } from "../ledger/run-signals.js";
import { childEnv, execPi } from "../member.js";
import { dataNonce } from "../envelope.js";
import { framedReportSections, reconcilePostmortem, reportText, runReportMarkdown, summaryMarkdown, totalUsage } from "../prompt.js";
import { buildRunGraph } from "../run-graph.js";
import { runGraphMarkdown } from "../run-graph-mermaid.js";
import type { CleanupStatus, ReportResource, RunReportInput } from "../prompt.js";
import { stopLabelFor } from "./controls.js";
import { buildDiagnosis } from "./diagnosis.js";
import { recordLifecycle, recordPhase } from "./lifecycle.js";
import { reapRunProcesses } from "./reap.js";
import { noteRunFinalized, noteRunReported } from "./swarm-finalize.js";
import { correctDeliverable, runDeliverable, runPostmortem } from "./synthesis.js";
import type { HordeRun, HordeState, Swarm } from "./types.js";
import { REPORT_TYPE, refreshRun, reportDetails, safeNotify } from "./ui.js";

/** Most deliverable warnings shown inline; REPORT.md keeps the full list. */
const INLINE_WARNING_CAP = 12;
/** Stops on a limit set before the run started, which are reviewed like a completion. */
const LIMIT_STOPS = new Set([stopLabelFor("budget"), stopLabelFor("deadline")]);

/** The ledger state a finished run is reported from. */
interface RunLedgers {
  ideaCounts: { open: number; inProgress: number; done: number };
  ideas: Idea[];
  findings: FindingEntry[];
  claims: ClaimEntry[];
  facts: FactEntry[];
  /** Resources this run claimed or reused, with the non-owners whose records cite each one. */
  resources: ReportResource[];
}

type CleanupResult = NonNullable<RunReportInput["cleanups"]>[number];

/** The report input, with the warning list the synthesis step appends to. */
type RunReport = RunReportInput & { consistencyWarnings: string[] };

/** Cancel every run timer; used at finalize and at session shutdown. */
export function stopRunTimers(run: HordeRun): void {
  if (run.cleanStopTimer) clearTimeout(run.cleanStopTimer);
  run.cleanStopTimer = undefined;
  run.cleanStopUntil = undefined;
  if (run.deadlineTimer) clearTimeout(run.deadlineTimer);
  run.deadlineTimer = undefined;
  if (run.solvedTimer) clearInterval(run.solvedTimer);
  run.solvedTimer = undefined;
  if (run.stallTimer) clearInterval(run.stallTimer);
  run.stallTimer = undefined;
  if (run.scheduleTimer) clearInterval(run.scheduleTimer);
  run.scheduleTimer = undefined;
}

/** Write a run file, reporting (not throwing) a failure so finalize keeps going. */
function writeRunFile(run: HordeRun, name: string, content: string): void {
  try {
    fs.writeFileSync(path.join(run.runDir, name), content, "utf-8");
  } catch (error) {
    safeNotify(run, `horde ${run.id}: could not write ${name} (${errorMessage(error)})`, "error");
  }
}

/**
 * Settle the goal-solved state from the signal files, then write the answer
 * artifact with its validation status before the sentinel files are cleared.
 */
function settleSolved(run: HordeRun): SettledAnswer | undefined {
  const rawState = readSolvedState(run.runDir);
  const solvedState = resolveSolvedState(rawState);
  archiveSolved(run.runDir, rawState);
  if (solvedState.contest && solvedState.proposal) {
    const status = `contested by ${solvedState.contest.member}: ${solvedState.contest.text}`;
    writeAnswer(run.runDir, run.id, solvedState.proposal, status);
    run.solved = undefined;
    run.solvedValidatedBy = undefined;
    run.solvedContested = true;
    clearSolved(run.runDir);
    clearCleanStop(run.runDir);
    return { proposal: solvedState.proposal, status };
  }
  if (!run.solved) run.solved = solvedState.proposal;
  if (
    run.solved &&
    !run.solvedValidatedBy &&
    solvedState.confirm &&
    solvedState.confirm.member !== run.solved.member
  ) {
    run.solvedValidatedBy = solvedState.confirm.member;
  }
  // `--until-stop`: the last banked answer stands unless a later proposal was validated too.
  if (run.lastRound && !(run.solved && run.solvedValidatedBy)) {
    run.solved = run.lastRound.proposal;
    run.solvedValidatedBy = run.lastRound.validator;
  }
  // A confirmation that completed coverage names the partial confirmations it joined.
  const joined = solvedState.confirm?.member === run.solvedValidatedBy ? solvedState.confirm?.joined ?? [] : [];
  if (run.solved) {
    const status = run.solvedValidatedBy
      ? validatedStatus(run.solvedValidatedBy, joined)
      : "unvalidated (no independent confirmation)";
    try {
      writeAnswer(run.runDir, run.id, run.solved, status);
    } catch (error) {
      safeNotify(run, `horde ${run.id}: could not write ANSWER.md (${errorMessage(error)})`, "error");
    }
  }
  clearSolved(run.runDir);
  clearCleanStop(run.runDir);
  if (!run.solved) return undefined;
  const withJoined = joined.length ? ` with ${joined.join(", ")}` : "";
  const confirmation = run.solvedValidatedBy ? `peer-confirmed by ${run.solvedValidatedBy}${withJoined}` : "no independent confirmation";
  return { proposal: run.solved, status: confirmation };
}

interface SettledAnswer {
  proposal: SolvedSignal;
  status: string;
}

/** The ideas ledger outlives a run: drop the ideas an earlier run had already closed. */
export function ideasOpenAtStart(ideas: Idea[], startClosedIdeaIds: number[]): Idea[] {
  const closedBefore = new Set(startClosedIdeaIds);
  return ideas.filter((idea) => !closedBefore.has(idea.id));
}

/** Each solve proposal the run withdrew, as "member: reason", in the order they were withdrawn. */
function withdrawnProposals(run: HordeRun): string[] {
  return readEvents(run.hordeDir, run.id)
    .filter((event) => event.action === "solved-withdrawn")
    .map((event) => `${String(event.payload?.member ?? "a member")}: ${String(event.payload?.reason ?? "no reason recorded")}`);
}

/**
 * A synthesized answer for a run that closed work without a solve proposal. It names the closed
 * and ruled-out ideas, each finding's review status, and the blockers open at freeze, so a run
 * whose members closed every idea without calling `horde solved` still ends with a scoreable
 * answer rather than none. Returns undefined when the run filed no findings and closed no ideas,
 * so a run that produced nothing gets no scaffold.
 */
export function answerScaffold(
  runId: string,
  ideas: Idea[],
  findingCount: number,
  acceptance: { status: string; hash: string; issues: string[] },
  /** `withdrawn` lists each solve proposal the run withdrew, as "member: reason". */
  opts: { hasDeliverable: boolean; withdrawn?: string[] | undefined },
): string | undefined {
  const withdrawn = opts.withdrawn ?? [];
  const lead = withdrawn.length
    ? `No solve proposal stood at the end of the run: ${withdrawn.length} proposed and withdrawn (${withdrawn.join("; ")}). `
    : "No member proposed a solve. ";
  const closed = ideas.filter((idea) => idea.mark === "x");
  const ruled = ideas.filter((idea) => idea.mark === "!");
  const openIdeas = ideas.filter((idea) => idea.mark === " " || idea.mark === "~");
  if (findingCount === 0 && closed.length === 0 && ruled.length === 0) return undefined;
  const reviews = acceptance.issues.filter((issue) => /^F\d+:/.test(issue));
  const blockers = acceptance.issues.filter((issue) => /^Q\d+ .*: \w+ blocking /.test(issue));
  const excluded = acceptance.issues.filter((issue) => /blocked by Q/.test(issue));
  const ideaLine = (idea: Idea): string =>
    `- #${idea.id} ${idea.text}${idea.owner ? ` (@${idea.owner})` : ""}${idea.note ? ` - ${idea.note}` : ""}`;
  const section = (title: string, lines: string[]): string[] => (lines.length ? ["", `## ${title}`, ...lines] : []);
  const findingLines = reviews.length
    ? reviews.map((review) => `- ${review}`)
    : findingCount
      ? [`- ${findingCount} finding(s) filed; see FINDINGS.md`]
      : [];
  return [
    `# Answer - run ${runId}`,
    "",
    lead +
      "This answer is synthesized from the run's closed ideas and filed " +
      "findings so the run has a scoreable result; it is not a member's claim. " +
      (opts.hasDeliverable ? "See DELIVERABLE.md for the reconciled operator output and " : "See ") +
      "ACCEPTANCE.md for the authoritative protocol status.",
    "",
    `Status: acceptance ${acceptance.status} (snapshot ${acceptance.hash}). ` +
      `${findingCount} finding(s) filed, ${closed.length} idea(s) closed, ${ruled.length} ruled out.`,
    ...section("Ideas closed", closed.map(ideaLine)),
    ...section("Ideas ruled out", ruled.map(ideaLine)),
    ...section("Ideas still open", openIdeas.map(ideaLine)),
    ...section("Findings and review status", findingLines),
    ...section("Open blockers at freeze", blockers.map((blocker) => `- ${blocker}`)),
    ...section("Artifacts excluded from recommended output", excluded.map((entry) => `- ${entry}`)),
    "",
  ].join("\n");
}

/**
 * The proposal body is the member's verbatim text and can predate later challenges and corrections.
 * The status names the blockers still open at freeze and the citations that changed after the
 * proposal pinned them (superseded or amended findings, republished artifacts) or the findings
 * filed since that it never names, and, once synthesis wrote it, points the operator at
 * DELIVERABLE.md as the reconciled output.
 */
function annotateAnswer(run: HordeRun, answer: SettledAnswer, acceptance: { hash: string; issues: string[] }, objection: string | undefined): void {
  const blockers = acceptance.issues.filter((issue) => /^Q\d+ .*: \w+ blocking /.test(issue)).map((issue) => issue.replace(/:/, ""));
  const parts = [answer.status];
  if (acceptance.issues.length) parts.push("acceptance incomplete");
  if (blockers.length) parts.push(`open blocking at freeze: ${blockers.join(", ")}`);
  if (objection) parts.push(objection);
  parts.push(`see ACCEPTANCE.md (snapshot ${acceptance.hash})`);
  if (run.deliverable) parts.push("reconciled operator output: DELIVERABLE.md; the proposal text below is verbatim and may be superseded there");
  try {
    writeAnswer(run.runDir, run.id, answer.proposal, parts.join("; "));
  } catch (error) {
    safeNotify(run, `horde ${run.id}: could not write ANSWER.md (${errorMessage(error)})`, "error");
  }
}

/**
 * Close or release in-progress ideas owned by any member of this run, so a
 * member that forgot to close an idea does not leave it stuck, and freeze the
 * claims of members that ended abnormally. Returns the released idea ids.
 */
async function reconcileRun(run: HordeRun): Promise<number[]> {
  const participants = run.sauron ? [...run.members, run.sauron.member] : run.members;
  const abnormalOwners = participants
    .filter((m) => m.endCause && m.endCause !== "completed")
    .map((m) => ({ name: m.name, cause: m.endCause ?? "unknown" }));
  const owners = Array.from(
    new Set([
      ...participants.map((member) => member.name),
      ...run.cleanStopNames,
      ...abnormalOwners.map((owner) => owner.name),
    ]),
  );
  let releasedIdeas: number[] = [];
  if (owners.length > 0) {
    try {
      const { closed, released } = await reconcileOwnedIdeas(run.hordeDir, run.id, owners);
      releasedIdeas = released;
      if (closed.length > 0 || released.length > 0) {
        const closedText = closed.map((item) => `#${item.id} (F${item.findingId})`).join(", ");
        const releasedText = released.map((id) => `#${id}`).join(", ");
        await postBoard(
          run.hordeDir,
          "parent",
          `finalize: closed ${closedText || "none"}; released ${releasedText || "none"}`,
        );
      }
    } catch (error) {
      safeNotify(run, `horde ${run.id}: could not reconcile ideas (${errorMessage(error)})`, "error");
    }
  }
  if (abnormalOwners.length > 0) {
    try {
      await markClaimsUnverified(run.hordeDir, abnormalOwners);
    } catch (error) {
      safeNotify(run, `horde ${run.id}: could not freeze claims (${errorMessage(error)})`, "error");
    }
  }
  return releasedIdeas;
}

/** Read the ledgers; a ledger removed mid-run reports as empty. */
function readRunLedgers(run: HordeRun): RunLedgers {
  const ledgers: RunLedgers = {
    ideaCounts: { open: 0, inProgress: 0, done: 0 },
    ideas: [],
    findings: [],
    claims: [],
    facts: [],
    resources: [],
  };
  try {
    const doc = parseIdeas(readHordeFile(run.hordeDir, "ideas"));
    ledgers.ideaCounts = countIdeas(doc);
    ledgers.ideas = [...doc.ideas.values()].map((entry) => entry.idea).sort((a, b) => a.id - b.id);
  } catch {
    // IDEAS.md was removed mid-run; report the run without its counters.
  }
  try {
    ledgers.findings = listFindingsForRun(run.hordeDir, run.id);
    ledgers.claims = listClaims(run.hordeDir);
    ledgers.facts = listFacts(run.hordeDir);
    const touched = new Set(readRunResources(run.runDir));
    const resources = listResources(run.hordeDir).filter((resource) => touched.has(resource.id));
    const citing = resourceCitingMembers(resources, ledgers.findings, collaborationState(run.hordeDir, run.id));
    ledgers.resources = resources.map((resource) => ({ ...resource, citedBy: citing.get(resource.id) ?? [] }));
  } catch {
    // FINDINGS/CLAIMS/FACTS.md was removed mid-run.
  }
  return ledgers;
}

/** Stderr signatures a container/process tool prints when its target is already gone. */
const CLEANUP_ABSENT =
  /no such (?:container|process|object|network|volume|image)|not found|no matching processes|is not running/i;

/**
 * Classify a teardown outcome. A teardown is idempotent: removing the target and
 * finding it already absent both leave the resource gone, so only a real error or
 * a timeout is a failure. `pkill`/`pgrep` exit 1 (no match) and the container
 * tools' "no such ..." are the benign absent cases.
 */
export function classifyCleanup(
  command: string,
  result: { code: number | null; timedOut: boolean; stderr: string },
): CleanupStatus {
  if (result.code === 0 && !result.timedOut) return "ok";
  if (result.timedOut) return "failed";
  const isProcessKill = /^\s*p(?:kill|grep)\b/.test(command);
  if (isProcessKill && result.code === 1 && result.stderr.trim() === "") return "noop";
  if (CLEANUP_ABSENT.test(result.stderr)) return "noop";
  return "failed";
}

async function runCleanup(run: HordeRun, item: PendingCleanup): Promise<CleanupResult> {
  if (item.blockedReason) {
    return { name: item.name, command: item.command, status: "failed", detail: `blocked: ${item.blockedReason}` };
  }
  const result = await execPi(
    { command: "bash", args: ["-lc", item.command] },
    { cwd: run.cwd, env: childEnv(), timeoutMs: 60_000, signal: run.controller.signal },
  );
  const status = classifyCleanup(item.command, result);
  const detail =
    status === "ok"
      ? "ok"
      : status === "noop"
        ? "nothing to remove"
        : result.timedOut
          ? "timed out"
          : result.stderr.trim() || `exit ${result.code ?? "signal"}`;
  return { name: item.name, command: item.command, status, detail: oneLine(detail, 160) };
}

/**
 * Tear down the labs this run registered before writing the report, so the
 * report states whether cleanup succeeded and no containers outlive the run.
 */
async function runCleanups(run: HordeRun): Promise<CleanupResult[]> {
  if (process.env.PI_HORDE_CLEANUP === "off") return [];
  const pending = pendingCleanups(run.hordeDir, run.id);
  const cleanups: CleanupResult[] = [];
  if (pending.length > 0) {
    run.finalizing = ["cleanup"];
    refreshRun(run);
    for (const item of pending) cleanups.push(await runCleanup(run, item));
  }
  const reaped = await reapRunProcesses(run.id, run.hordeDir);
  cleanups.push(...reaped);
  if (cleanups.length === 0) return [];
  const failed = cleanups.filter((item) => item.status === "failed");
  const done = [
    ...(pending.length > 0 ? [`cleaned up ${pending.length} resource(s)`] : []),
    ...(reaped.length > 0 ? [`stopped ${reaped.length} process(es) members left running`] : []),
  ];
  safeNotify(
    run,
    failed.length > 0
      ? `horde ${run.id}: ${failed.length} cleanup step(s) failed`
      : `horde ${run.id}: ${done.join("; ")}`,
    failed.length > 0 ? "warning" : "info",
  );
  return cleanups;
}

function runOutcome(run: HordeRun): string {
  if (run.canary === "failed" && run.userStop !== true) return "canary-failed";
  if (run.solvedContested) return "solved-contested";
  if (run.stagnated && !run.solved && !run.stopped) return "stagnated";
  if (run.acceptance === "incomplete" && !run.stopped) return "completed-incomplete";
  if (run.solved && run.solvedValidatedBy && run.acceptance !== "incomplete") return "solved";
  if (run.solved) return run.acceptance === "incomplete" ? "solved-incomplete" : "solved-unvalidated";
  if (run.solvedContested) return "solved-contested";
  if (run.stopped && run.cleanStopNames.length > 0) return "stopped-clean";
  if (run.stopped) return "stopped-hard";
  return "completed";
}

/** Write SUMMARY.md and REPORT.md; returns the report input for the synthesis rewrite. */
function writeRunReports(
  run: HordeRun,
  ledgers: RunLedgers,
  releasedIdeas: number[],
  cleanups: CleanupResult[],
  now: number,
): RunReport {
  const { findings, claims, facts, resources } = ledgers;
  const clusters = clusterFindings(findings);
  // Results that only reached the board during wrap-up would otherwise be
  // invisible to REPORT.md; surface them in the diagnosis.
  const latePosts = lateBoardPosts(run.hordeDir, run.id, findings);
  const consistencyWarnings = reportConsistencyWarnings(run, findings, clusters, resources);
  const reviewState = collaborationState(run.hordeDir, run.id);
  run.diagnosis = buildDiagnosis(run, {
    findings,
    scopedReviews: reviewState.reviews,
    reviewMessages: reviewState.messages,
    distinctFindings: clusters.length,
    claims,
    released: releasedIdeas,
    latePosts,
  });
  const memberPosts = lastBoardPostsByMember(run.hordeDir, run.id);
  const outcome = runOutcome(run);
  run.outcome = outcome;
  let events: HordeEvent[] = [];
  try {
    events = readEvents(run.hordeDir, run.id);
  } catch (error) {
    safeNotify(run, `horde ${run.id}: could not read events for the report (${errorMessage(error)})`, "error");
  }
  writeRunFile(
    run,
    "SUMMARY.md",
    summaryMarkdown({ ...run, outcome, findings, ideas: ledgers.ideas, memberPosts, scopedReviews: reviewState.reviews, reviewMessages: reviewState.messages }, now),
  );
  if (run.sauron) {
    const { line, member } = run.sauron;
    writeRunFile(run, "sauron.json", JSON.stringify({ line, turns: member.lifetimeTurns ?? 0, usage: member.lifetime }));
  }
  const reportInput: RunReport = {
    ...run,
    outcome,
    solvedConfirmations: solvedConfirmations(events, run.solved?.revision),
    ideaCreations: { created: ideaCreationCount(events), absorbed: absorbedIdeaCreations(events) },
    scopedReviews: reviewState.reviews,
    reviewMessages: reviewState.messages,
    canary: run.canary,
    canaryError: run.canaryError,
    findings,
    ideas: ledgers.ideas,
    releasedIdeas,
    clusters,
    claims,
    facts: facts.filter((fact) => fact.id > run.startFactId),
    priorFacts: facts.filter((fact) => fact.id <= run.startFactId),
    resources,
    cleanups,
    solvedValidatedBy: run.solvedValidatedBy,
    solvedContested: run.solvedContested,
    lateBoardPosts: latePosts,
    consistencyWarnings,
  };
  writeRunFile(run, "REPORT.md", runReportMarkdown(reportInput, now));
  return reportInput;
}

/**
 * A correction pass is kept only when it fixed something and returned the whole document: fewer
 * wrong citations than the draft, and not a truncated or summarized rewrite.
 */
export function acceptCorrection(draft: string, corrected: string, before: number, after: number): boolean {
  return after < before && corrected.length >= draft.length * 0.8;
}

/** Generate DELIVERABLE.md and append a capped block of its verification warnings. */
async function produceDeliverable(
  state: HordeState,
  run: HordeRun,
  ledgers: RunLedgers,
  consistencyWarnings: string[],
): Promise<void> {
  run.deliverable = await runDeliverable(state, run);
  if (!run.deliverable) return;
  if (run.deliverableError) {
    // The helper failed: there is no prose to check, and DELIVERABLE.md says so in one line.
    safeNotify(run, `horde ${run.id}: no deliverable was written (${run.deliverableError})`, "error");
    writeRunFile(run, "DELIVERABLE.md", `${run.deliverableError}\n`);
    run.deliverable = undefined;
    return;
  }
  // Objectively-wrong citations (a missing resource, a nonexistent path, or a V# reviewing a
  // different target or an earlier revision) are struck from the prose, not carried as an advisory
  // the deliverable keeps standing on.
  // Only unambiguous ids (V#, R#) are excised; a cited path is often a topical reference to an
  // external file (ads.txt, sellers.json), so striking it would corrupt the sentence. A bad path
  // stays in place and reappears below as an ordinary advisory instead.
  const wrong = (text: string) => strippableCitations(blockingCitations(run, text, ledgers.resources, ledgers.findings));
  let draft: string = run.deliverable;
  let removed = wrong(draft);
  if (removed.length > 0) {
    // The writer gets one pass to fix them; whatever is still wrong after it is struck.
    const corrected = await correctDeliverable(state, run, draft, removed.map((issue) => issue.message));
    const left = corrected ? wrong(corrected) : removed;
    if (corrected && acceptCorrection(draft, corrected, removed.length, left.length)) {
      await recordLifecycle(run, "deliverable-corrected", { asked: removed.map((issue) => issue.token), left: left.map((issue) => issue.token) });
      draft = corrected;
      removed = left;
    }
  }
  if (removed.length > 0) draft = stripCitations(draft, removed.map((issue) => issue.token)).text;
  run.deliverable = draft;
  // The soft advisory warnings are recomputed over the struck text, so the removed ids are gone.
  const warnings = generatedArtifactWarnings(
    run,
    "DELIVERABLE.md",
    run.deliverable,
    ledgers.resources,
    ledgers.findings,
  );
  if (removed.length > 0) {
    const messages = removed.map((issue) => `DELIVERABLE.md ${issue.message}`);
    consistencyWarnings.push(...messages);
    run.deliverable +=
      `\n\n## Citation errors (removed)\n\n` +
      `These citations were struck from the text above; the deliverable's claims must not rest on them.\n\n` +
      messages.map((message) => `- ${message}`).join("\n");
  }
  if (warnings.length > 0) {
    consistencyWarnings.push(...warnings);
    // A wall of low-confidence warnings makes the artifact less trustworthy.
    const inline = warnings.slice(0, INLINE_WARNING_CAP);
    run.deliverable +=
      `\n\n## Verification warnings\n\n` +
      inline.map((warning) => `- ${warning}`).join("\n") +
      (warnings.length > inline.length
        ? `\n- ...and ${warnings.length - inline.length} more (see REPORT.md)`
        : "");
  }
  const acceptanceFile = path.join(run.runDir, "ACCEPTANCE.json");
  const issues: string[] = fs.existsSync(acceptanceFile) ? JSON.parse(fs.readFileSync(acceptanceFile, "utf8")).issues ?? [] : [];
  run.deliverable += `\n\n## Acceptance record\n\nSnapshot: ${run.snapshotHash ?? "unavailable"}. Status: ${run.acceptance ?? "unknown"}. See ACCEPTANCE.md and COLLABORATION.md. Protocol status below is authoritative; prose descriptions do not close requests or accept artifacts.\n${issues.map((issue) => `- ${issue}`).join("\n")}\n`;
  writeRunFile(run, "DELIVERABLE.md", run.deliverable);
}

/**
 * Generate the post-mortem and cross-check the reviewer's cited ids against the
 * ledger. Path existence is not checked: a post-mortem legitimately names absent files.
 */
/**
 * Consistency notes for a synthesized post-mortem: citations of a finding, fact or resource that no
 * ledger the run can see owns. A swarm horde also sees the project corpus it builds on (`corpusDir`,
 * its `.horde`), so a carried id is counted as known and not flagged (#195). A plain run's corpus is
 * its own horde dir, so the union is a no-op there.
 */
export function postmortemConsistencyNotes(
  text: string,
  run: HordeRun,
  facts: FactEntry[],
  corpusDir: string | undefined,
): string[] {
  let findingIds = new Set<number>();
  try {
    findingIds = new Set(parseFindings(readHordeFile(run.hordeDir, "findings")).map((f) => f.id));
  } catch {
    // FINDINGS.md was removed mid-run; skip the finding cross-check.
  }
  const factIds = new Set(facts.map((fact) => fact.id));
  const knownResources = new Set(listResources(run.hordeDir).map((resource) => resource.id));
  if (corpusDir !== undefined && corpusDir !== run.hordeDir) {
    try {
      for (const finding of parseFindings(readHordeFile(corpusDir, "findings"))) {
        findingIds.add(finding.id);
      }
    } catch {
      // The project corpus has no FINDINGS.md; nothing is carried.
    }
    for (const fact of listFacts(corpusDir)) factIds.add(fact.id);
    for (const resource of listResources(corpusDir)) knownResources.add(resource.id);
  }
  const notes = ledgerCitationWarnings("post-mortem", text, findingIds, factIds);
  for (const id of resourceCitations(text)) {
    if (!knownResources.has(id)) notes.push(`post-mortem cites unknown resource R${id}`);
  }
  return [...new Set(notes)];
}

async function producePostmortem(state: HordeState, run: HordeRun, facts: FactEntry[]): Promise<void> {
  run.postmortem = await runPostmortem(state, run);
  if (!run.postmortem) return;
  const swarm = [state.active, state.finalizing].find((s) => s?.runs.includes(run));
  const notes = postmortemConsistencyNotes(run.postmortem, run, facts, swarm?.hordeDir);
  if (notes.length > 0) {
    run.postmortem +=
      `\n\n## Consistency notes (automated)\n\n` + notes.map((note) => `- ${note}`).join("\n");
  }
  run.postmortem = reconcilePostmortem(run.postmortem, run.outcome);
}

/**
 * Run the deliverable and post-mortem helpers, then rewrite REPORT.md with them.
 * The deliverable goes first so the post-mortem reviews the artifact the
 * operator actually reads, not a REPORT.md that predates it.
 */
async function synthesize(
  state: HordeState,
  run: HordeRun,
  ledgers: RunLedgers,
  reportInput: RunReport,
  now: number,
): Promise<void> {
  // A solved run is an early success, and a budget or deadline stop is a limit the operator set
  // up front, so both still get the automatic post-mortem; only a stop issued by hand suppresses
  // it. A member keeps the label of the first stop that reached it, so a stop-hard during the
  // budget wind-down does not count as the reason the run ended.
  const limitStop = run.members.some((m) => m.stoppedBy !== undefined && LIMIT_STOPS.has(m.stoppedBy));
  const autoPostmortem =
    process.env.PI_HORDE_POSTMORTEM !== "off" &&
    (run.userStop !== true || run.solved !== undefined || limitStop);
  const wantPostmortem = run.postmortemFlag === true || autoPostmortem;
  const hardStop = run.cleanStopNames.length === 0 && run.userStop === true;
  const wantDeliverable = process.env.PI_HORDE_DELIVERABLE !== "off" && !hardStop;
  const steps: string[] = [];
  if (wantDeliverable) steps.push("deliverable");
  if (wantPostmortem) steps.push("post-mortem");
  if (steps.length > 0) {
    run.finalizing = steps;
    refreshRun(run);
  }
  run.deliverable = undefined;
  run.deliverableError = undefined;
  run.postmortemError = undefined;
  if (wantDeliverable) {
    await recordPhase(run, "deliverable", "start");
    await produceDeliverable(state, run, ledgers, reportInput.consistencyWarnings);
    await recordPhase(run, "deliverable", "end", {
      written: Boolean(run.deliverable), ...(run.deliverableError ? { error: run.deliverableError } : {}),
    });
  }
  if (wantPostmortem) {
    run.finalizing = ["post-mortem"];
    refreshRun(run);
  }
  run.postmortem = undefined;
  if (wantPostmortem) {
    await recordPhase(run, "post-mortem", "start");
    await producePostmortem(state, run, ledgers.facts);
    await recordPhase(run, "post-mortem", "end", {
      written: Boolean(run.postmortem) && !run.postmortemError, ...(run.postmortemError ? { error: run.postmortemError } : {}),
    });
  }
  if (!run.postmortem && !run.deliverable && !run.deliverableError) return;
  try {
    if (run.postmortem) {
      fs.writeFileSync(path.join(run.runDir, "POSTMORTEM.md"), run.postmortem, "utf-8");
    }
    fs.writeFileSync(
      path.join(run.runDir, "REPORT.md"),
      runReportMarkdown(
        { ...reportInput, postmortem: run.postmortem, deliverable: run.deliverable, deliverableError: run.deliverableError },
        now,
      ),
      "utf-8",
    );
  } catch (error) {
    safeNotify(
      run,
      `horde ${run.id}: could not write synthesis files (${errorMessage(error)})`,
      "error",
    );
  }
}

/**
 * Inject the run report into the parent conversation. A horde of a larger swarm only notifies:
 * the swarm sends one merged report once every horde has finished.
 */
function sendReport(state: HordeState, swarm: Swarm, run: HordeRun, ledgers: RunLedgers, now: number): void {
  if (swarm.hordes > 1) {
    safeNotify(run, `horde ${run.id} ${run.stopped ? "stopped" : "finished"} (${run.outcome ?? "finished"})`, "info");
    return;
  }
  const sections = framedReportSections(
    reportText(run, ledgers.ideaCounts, ledgers.findings.length, now),
    run,
    dataNonce(),
  );
  state.pi.sendMessage(
    {
      customType: REPORT_TYPE,
      content: sections.join("\n\n"),
      display: true,
      details: reportDetails(run, now),
    },
    // A clean stop has wind-down summaries worth synthesizing; a hard stop
    // and a normal finish keep the parent idle unless it is not stopped.
    { deliverAs: "followUp", triggerTurn: run.cleanStopNames.length > 0 || !run.stopped },
  );
  safeNotify(run, `horde ${run.id} ${run.stopped ? "stopped" : "finished"}`, "info");
}

/** GRAPH.md: the run's Mermaid graph, linked to the dashboard when one was started. */
export function writeRunGraph(run: HordeRun): void {
  try {
    const graph = buildRunGraph({
      runId: run.id,
      events: readEvents(run.hordeDir, run.id),
      members: run.members.map((member) => ({ name: member.name, status: member.status })),
      startedAt: run.startedAt,
    });
    writeRunFile(run, "GRAPH.md", runGraphMarkdown(graph, run.dashboardUrl ?? ""));
  } catch (error) {
    safeNotify(run, `horde ${run.id}: could not build GRAPH.md (${errorMessage(error)})`, "error");
  }
}

/**
 * Wind a run down once every member has exited: reconcile, report, synthesize, notify. The
 * swarm's slot frees once every horde has reported, and the swarm step follows the last finalize.
 */
export async function finalizeRun(state: HordeState, swarm: Swarm, run: HordeRun): Promise<void> {
  const now = Date.now();
  try {
    if (state.disposed) return;
    stopRunTimers(run);
    const answer = settleSolved(run);
    const releasedIdeas = await reconcileRun(run);
    const ledgers = readRunLedgers(run);
    await clearOrphanedBlockers(run.hordeDir, run.id);
    const acceptance = freezeAcceptance(run.hordeDir, run.id, run.startIdeaId);
    run.acceptance = acceptance.status;
    run.snapshotHash = acceptance.hash;
    await recordLifecycle(run, "acceptance", { status: acceptance.status, hash: acceptance.hash, issues: acceptance.issues.length });
    const objection = answer ? answerObjectionFor(run.hordeDir, run.id, answer.proposal) : undefined;
    const annotate = answer !== undefined && (acceptance.issues.length > 0 || objection !== undefined);
    if (annotate) annotateAnswer(run, answer, acceptance, objection);
    // No proposal stands: synthesize a scoreable answer from the closed work instead of none.
    const scaffold = answer === undefined;
    const withdrawn = scaffold ? withdrawnProposals(run) : [];
    const runIdeas = ideasOpenAtStart(ledgers.ideas, run.startClosedIdeaIds);
    if (scaffold) {
      const content = answerScaffold(run.id, runIdeas, ledgers.findings.length, acceptance, { hasDeliverable: false, withdrawn });
      if (content) writeRunFile(run, "ANSWER.md", content);
    }
    // Workers and bounded repairs have exited; only now may their labs be torn down.
    const cleanups = await runCleanups(run);
    const reportInput = writeRunReports(run, ledgers, releasedIdeas, cleanups, now);
    // Free the slot before the (possibly slow) synthesis so a new run can start.
    noteRunReported(state, swarm, run);
    await synthesize(state, run, ledgers, reportInput, now);
    if (annotate && run.deliverable) annotateAnswer(run, answer, acceptance, objection);
    if (scaffold && run.deliverable) {
      const content = answerScaffold(run.id, runIdeas, ledgers.findings.length, acceptance, { hasDeliverable: true, withdrawn });
      if (content) writeRunFile(run, "ANSWER.md", content);
    }
    sendReport(state, swarm, run, ledgers, now);
    await recordLifecycle(run, "run-end", {
      outcome: runOutcome(run), elapsedMs: Date.now() - run.startedAt, stopLabel: run.stopLabel,
      spent: totalUsage(run.members, run.sauron?.member).cost, budget: run.budget,
    });
    writeRunGraph(run);
  } catch (error) {
    safeNotify(run, `horde ${run.id} failed to finalize: ${errorMessage(error)}`, "error");
  } finally {
    noteRunReported(state, swarm, run);
    run.finalizing = undefined;
    await noteRunFinalized(state, swarm, run);
  }
}
