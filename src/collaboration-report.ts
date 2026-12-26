import * as fs from "node:fs";
import * as path from "node:path";
import { artifactAccepted, artifactLimits, artifactSuccessor, blockingMessages, collaborationState, hasUncheckedScope, neverDelivered, openMessages, partialArtifactReviews } from "./ledger/collaboration.js";
import type { ArtifactRecord, CollaborationState, OperatorMessage, PeerMessage, ReviewRecord } from "./ledger/collaboration.js";
import { readEvents } from "./ledger/events.js";
import type { HordeEvent } from "./ledger/events.js";
import { oneLine } from "./format.js";
import { carriedPartialReviews, findingReviewState, findingRevision, listFindingsForRun, onlyInconclusive } from "./ledger/findings.js";
import { listIdeas } from "./ledger/ideas.js";
import { LEDGER_NAMES, writeFileAtomic } from "./ledger/files.js";
import { currentTarget, hashText, targetInfo } from "./tool/collaboration-target.js";
import { missingResourcePaths } from "./citation-paths.js";
import { recordEvent } from "./ledger/events.js";

export interface CollaborationReport {
  runId: string;
  sequence: number;
  state: CollaborationState;
  issues: string[];
  /**
   * Blocking messages reclassified at freeze because no recipient ever received them: they cannot
   * be an objection anyone could answer, so they are recorded here instead of held against
   * acceptance (#150). Empty before the run ends, when an undelivered blocker may still be delivered.
   */
  notes: string[];
  /** Limits the accepting reviews disclosed outside each accepted artifact's criteria. */
  limits: string[];
  acceptedArtifacts: string[];
  acceptedDocuments: string[];
  acceptedRunnableArtifacts: string[];
  metrics: Record<string, number>;
}

/**
 * The start time of the solve proposal still standing at the end of the run, or undefined when none
 * stands. Walking the solve lifecycle in order, a `solved-proposed` or `solved-reopened` sets the
 * standing proposal and a later `solved-withdrawn` or `solved-contested` clears it; whatever is set
 * after the last such event is what held at freeze. Used to bound which late undelivered blockers
 * are wind-down noise (#150), so a run with no standing proposal excuses nothing.
 */
function standingSolveProposalAt(events: HordeEvent[]): number | undefined {
  let at: number | undefined;
  for (const event of events) {
    if (event.action === "solved-proposed" || event.action === "solved-reopened") at = Date.parse(event.at);
    else if (event.action === "solved-withdrawn" || event.action === "solved-contested") at = undefined;
  }
  return at;
}

/** The shared read context for acceptance checks: the run, its state, and the excused blockers. */
interface ReportContext {
  hordeDir: string;
  runId: string;
  state: CollaborationState;
  /** The run's blocking messages, computed once and shared across the artifact/dependency walk. */
  blockers: PeerMessage[];
  /** Blocking message ids reclassified as infra notes, so acceptance ignores them (#150). */
  excused: Set<string>;
}

function dependencyProblem(rc: ReportContext, dependency: ArtifactRecord["dependencies"][number], ancestors: Set<string>): string | undefined {
  const { hordeDir, runId, state, blockers, excused } = rc;
  const ctx = { hordeDir, runId, actor: "parent" };
  const { target, revision } = dependency;
  let current: string;
  try {
    const successor = currentTarget(ctx, target);
    if (successor !== target) return `dependency ${target} superseded by ${successor}; republish against ${successor} and request a fresh review`;
    current = targetInfo(ctx, state, target).revision;
  } catch (error) {
    return `dependency ${target} unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (current !== revision) return `dependency ${target} changed`;
  const open = blockers.filter((m) => m.target === target && !excused.has(m.id));
  if (open.length) return `dependency ${target} has open blocking ${open.map((m) => m.id).join(", ")}`;
  const latest = new Map(state.reviews.filter((r) => r.target === target && r.revision === revision).map((r) => [r.actor, r]));
  if ([...latest.values()].some((r) => r.verdict === "refutes")) return `dependency ${target} refuted`;
  const parent = state.artifacts.find((a) => a.id === target);
  if (parent && artifactProblem(rc, parent, ancestors)) return `dependency artifact ${target} is not accepted`;
  return undefined;
}

function artifactProblem(rc: ReportContext, artifact: ArtifactRecord, visited = new Set<string>()): string | undefined {
  const { hordeDir, runId, state, blockers, excused } = rc;
  if (visited.has(artifact.id)) return "cyclic artifact dependency";
  const ancestors = new Set([...visited, artifact.id]);
  for (const dependency of artifact.dependencies) {
    const problem = dependencyProblem(rc, dependency, ancestors);
    if (problem) return problem;
  }
  try {
    const root = fs.realpathSync(path.join(hordeDir, "runs", runId, "artifacts"));
    const file = fs.realpathSync(path.join(hordeDir, "runs", runId, artifact.path));
    if (!file.startsWith(root + path.sep) || hashText(fs.readFileSync(file)) !== artifact.hash) return "file changed after publication";
  } catch { return "published file unavailable"; }
  // A blocker is named as such: the acceptance text is read by members and the deliverable, and
  // "needs a review" sent them after a review that already existed.
  const blocker = blockers.find((m) => m.target === artifact.id && !excused.has(m.id));
  if (blocker) return `blocked by ${blocker.id} (${blocker.state} blocking ${blocker.kind} from ${blocker.sender}${neverDelivered(blocker) ? ", never delivered" : ""})`;
  if (artifactAccepted(state, artifact)) return undefined;
  // A partial review is coverage debt, not an objection: the acceptance names what it left
  // unchecked so a full review, or one covering that scope, can settle it.
  const partial = partialArtifactReviews(state, artifact).map((r) => `${r.id} (${r.actor}) left unchecked: ${r.unchecked.trim()}`);
  const need = artifact.kind === "document"
    ? "needs a full independent review against document criteria"
    : "needs a full independent tested/reproduced review";
  return partial.length ? `${need}; ${partial.join("; ")}` : need;
}

export function loadCollaborationReport(hordeDir: string, runId: string, terminal = false): CollaborationReport {
  const events = readEvents(hordeDir, runId);
  const state = collaborationState(hordeDir, runId);
  const blockers = blockingMessages(state);
  // A blocker raised during the proposal that is still standing at freeze, and never delivered to
  // any recipient, is wind-down-race noise nobody could answer, not a dispute from active work; at
  // freeze it is an infra note, not an acceptance blocker (#150). The exemption is anchored to the
  // proposal actually in effect at the end: the last `solved-proposed`/`solved-reopened` that no
  // later withdrawal or contest cleared. If no proposal still stands, nothing is excused, so a
  // dispute raised during work that continued past a withdrawn proposal is never dropped. Finalize
  // runs only after every member has exited, so an undelivered blocker here is genuinely
  // undeliverable, and before the run ends (non-terminal) nothing is excused at all.
  const standingProposalAt = terminal ? standingSolveProposalAt(events) : undefined;
  const excused = new Set(
    standingProposalAt === undefined
      ? []
      : blockers.filter((m) => neverDelivered(m) && Date.parse(m.createdAt) >= standingProposalAt).map((m) => m.id),
  );
  const notes = blockers
    .filter((m) => excused.has(m.id))
    .map((m) => `infra: ${m.id} ${m.target}: blocking ${m.kind} from ${m.sender} was raised under the standing solve proposal and never delivered before the run ended; not counted against acceptance`);
  const runFindings = listFindingsForRun(hordeDir, runId);
  const awaiting = (m: PeerMessage): string => {
    const revised = blockerRevisionState(state, runFindings, m);
    if (!revised || revised.reviews.length > 0) return "";
    return `; ${changeText(m, revised)} after it was raised and that revision has no independent review (fixed, awaiting reattestation)`;
  };
  const issues = blockers
    .filter((m) => !excused.has(m.id))
    .map((m) => `${m.id} ${m.target}: ${m.state} blocking ${m.kind}${neverDelivered(m) ? " (never delivered)" : ""}${awaiting(m)}`);
  const rc: ReportContext = { hordeDir, runId, state, blockers, excused };
  const acceptedArtifacts: string[] = [];
  const limits: string[] = [];
  for (const artifact of state.artifacts) {
    // A replaced artifact is history, like a superseded finding: its successor carries acceptance.
    const successor = artifactSuccessor(state.artifacts, artifact.id);
    if (successor) {
      notes.push(`${artifact.id}@${artifact.hash.slice(0, 12)} superseded by ${successor.id}; not a recommended output, and its requests resolve against ${successor.id}`);
      continue;
    }
    const problem = artifactProblem(rc, artifact);
    if (problem) {
      issues.push(`${artifact.id}@${artifact.hash}: ${problem}; exclude from recommended ${artifact.kind === "document" ? "document" : "runnable"} outputs`);
      continue;
    }
    acceptedArtifacts.push(artifact.id);
    limits.push(...artifactLimits(state, artifact).map((limit) => `${artifact.id}@${artifact.hash}: accepted with limits outside its criteria; ${limit}`));
  }
  for (const f of listFindingsForRun(hordeDir, runId)) {
    if (f.supersededBy !== undefined) continue;
    const target = `F${f.id}`;
    const revision = findingRevision(f);
    const reviews = state.reviews.filter((r) => r.target === target && r.revision === revision);
    const latest = new Map(reviews.map((r) => [r.actor, r]));
    if ([...latest.values()].some((r) => r.verdict === "refutes")) issues.push(`${target}: current revision refuted`);
    if (state.evidence.some((e) => e.target === target && e.revision === revision && e.relation === "contradicts") && !reviews.some((r) => r.verdict === "supports" && r.evidence.some((id) => state.evidence.find((e) => e.id === id)?.relation === "contradicts"))) issues.push(`${target}: contradicting evidence needs explicit adjudication`);
  }
  const messages = state.messages;
  const delays = messages.flatMap((m) => Object.values(m.deliveries).slice(0, 1).map((time) => Date.parse(time) - Date.parse(m.createdAt)));
  const acceptedDocuments = state.artifacts.filter((a) => a.kind === "document" && acceptedArtifacts.includes(a.id)).map((a) => a.id);
  const acceptedRunnableArtifacts = acceptedArtifacts.filter((id) => !acceptedDocuments.includes(id));
  return { runId, sequence: state.seq, state, issues, notes, limits, acceptedArtifacts, acceptedDocuments, acceptedRunnableArtifacts, metrics: {
    events: events.length, rejected: events.filter((e) => e.outcome === "rejected").length,
    unresolved: openMessages(state).length, blocking: blockers.length,
    resolvedChallenges: messages.filter((m) => m.kind === "challenge" && m.state === "resolved").length,
    deferredChallenges: messages.filter((m) => m.kind === "challenge" && m.state === "deferred").length,
    openChallenges: messages.filter((m) => m.kind === "challenge" && m.state !== "resolved" && m.state !== "deferred").length,
    meanDeliveryMs: delays.length ? Math.round(delays.reduce((a, b) => a + b, 0) / delays.length) : 0,
    acceptedArtifacts: acceptedArtifacts.length,
    acceptedDocuments: acceptedDocuments.length, acceptedRunnableArtifacts: acceptedRunnableArtifacts.length,
  } };
}

function withEvidence(text: string, evidence: string[] | undefined): string {
  return evidence?.length ? `${text} (evidence ${evidence.join(", ")})` : text;
}

/** The response and the resolution are different actors' decisions; each shows with its own evidence. */
function messageMarkdown(m: PeerMessage): string {
  const lines = [
    `- ${m.id} ${m.sender} -> ${m.to} ${m.target}@${m.revision} [${m.state}] ${m.kind}${m.blocking ? " BLOCKING" : ""}`,
    `  ${m.text}`,
    `  Response: ${m.response ? withEvidence(m.response, m.responseEvidence) : "pending"}`,
  ];
  if (m.resolution !== undefined) lines.push(`  ${m.state === "deferred" ? "Deferred" : "Resolution"}: ${withEvidence(m.resolution, m.resolutionEvidence)}`);
  lines.push(`  Evidence: ${m.evidence.join(", ") || "none"}; created ${m.createdAt}; updated ${m.updatedAt}`);
  return lines.join("\n");
}

/** An instruction from the user, with the members whose sessions had it inserted. */
function operatorMarkdown(m: OperatorMessage): string {
  const delivered = [...new Set(Object.keys(m.deliveries).map((key) => key.split(":")[0] ?? key))];
  return `- ${m.id} operator -> ${m.to.join(", ")}; sent ${m.createdAt}; delivered to ${delivered.join(", ") || "nobody yet"}\n  ${m.text}`;
}

/** A review of a revision its target has since left: kept as history, not as current support. */
function reviewRevisionNote(revision: string, current: string | undefined): string {
  return current === undefined || current === revision ? "" : ` EARLIER REVISION (current @${current.slice(0, 12)})`;
}

function collaborationMarkdown(report: CollaborationReport, findingRevisions: Map<string, string>): string {
  const { state } = report;
  const current = new Map([...findingRevisions, ...state.artifacts.map((a) => [a.id, a.hash] as const)]);
  return [
    `# Collaboration ${report.runId}`, `\nEvent high-water mark: ${report.sequence}. Delivery records context insertion, not comprehension.`,
    "\n## Acceptance issues", ...(report.issues.length ? report.issues.map((i) => `- ${i}`) : ["- No protocol-level issues recorded; task acceptance still requires coverage and review."]),
    ...(report.notes.length ? ["\n## Infra notes (not counted against acceptance)", ...report.notes.map((n) => `- ${n}`)] : []),
    "\n## Accepted with limits", ...(report.limits.length ? report.limits.map((l) => `- ${l}`) : ["- none disclosed"]),
    ...(state.operatorMessages.length ? ["\n## Operator instructions", ...state.operatorMessages.map(operatorMarkdown)] : []),
    "\n## Questions, challenges and handoffs", ...state.messages.map(messageMarkdown),
    "\n## Artifact revisions", ...state.artifacts.map((a) => `- ${a.id} ${a.path}@${a.hash} owner=${a.owner} kind=${a.kind ?? "runnable"} snapshot=${a.snapshot} accepted=${report.acceptedArtifacts.includes(a.id)}\n  Criteria: ${a.criteria}\n  Dependencies: ${JSON.stringify(a.dependencies)}${a.changeNote ? `\n  Change: ${a.changeNote}` : ""}`),
    "\n## Reviews", ...state.reviews.map((r) => `- ${r.id} ${r.target}@${r.revision} @${r.actor} ${r.verdict} [${r.support}] evidence=${r.evidence.join(",")}${r.reattests ? ` reattests=${r.reattests}` : ""}${reviewRevisionNote(r.revision, current.get(r.target))}\n  Checked: ${r.checked}\n  Unchecked: ${r.unchecked || "none declared"}\n  Limits: ${r.limits || "none disclosed"}\n  ${r.text}`),
    "\n## Evidence", ...state.evidence.map((e) => `- ${e.id} ${e.target}@${e.revision} @${e.actor} ${e.relation}${e.path ? ` ${e.path}@${e.hash}` : ""}\n  ${e.text}`),
    "\n## Resources", ...state.resources.map((r) => `- ${r.target} ${r.state} generation=${r.generation} @${r.owner}/${r.attempt} ports=${r.ports.join(",")} lease=${new Date(r.leaseUntil).toISOString()}\n  Health: ${r.health}`),
    "\n## Metrics", ...Object.entries(report.metrics).map(([key, value]) => `- ${key}: ${value}`), "",
  ].join("\n");
}

/** The run's verifier from TASK.md, so freeze can hold the verifier's own findings to a peer check. */
function runVerifier(hordeDir: string, runId: string): string | undefined {
  const task = path.join(hordeDir, "runs", runId, "TASK.md");
  if (!fs.existsSync(task)) return undefined;
  return /^Verifier: (member-\d+)/m.exec(fs.readFileSync(task, "utf8"))?.[1];
}

interface CoverageCounts {
  full: number;
  limited: number;
  unreviewed: number;
  disputed: number;
  legacy: number;
  superseded: number;
}

/** Review-coverage totals by status, so a surface reports full / limited / unreviewed as distinct numbers rather than one tally (#164). */
function coverageCounts(checks: { status: string }[]): CoverageCounts {
  const of = (status: string): number => checks.filter((c) => c.status === status).length;
  return { full: of("full"), limited: of("limited"), unreviewed: of("unreviewed"), disputed: of("disputed"), legacy: of("legacy"), superseded: of("superseded") };
}

/** One acceptance-header line stating the coverage split, so 0 full-scope cannot read as settled. */
function coverageLine(c: CoverageCounts, total: number): string {
  return `Finding review coverage: ${c.full} full-scope, ${c.limited} limited/inconclusive, ${c.unreviewed} unreviewed, ${c.disputed} disputed, ${c.legacy} legacy-only, ${c.superseded} superseded (of ${total})`;
}

/** The current revision and owner of an F# finding or an A# artifact, if known. */
function blockerTargetInfo(state: CollaborationState, findings: RunFindings, target: string): { revision: string; owner: string } | undefined {
  const finding = findings.find((f) => `F${f.id}` === target);
  if (finding) return { revision: findingRevision(finding), owner: finding.author };
  const artifact = state.artifacts.find((a) => a.id === target);
  return artifact ? { revision: artifact.hash, owner: artifact.owner } : undefined;
}

type RunFindings = ReturnType<typeof listFindingsForRun>;

/** Every target from `target` along its supersession chain, the first included. */
function supersessionChain(state: CollaborationState, findings: RunFindings, target: string): string[] {
  const chain = [target];
  for (;;) {
    const next = nextInChain(state, findings, chain.at(-1) ?? target);
    if (next === undefined || chain.includes(next)) return chain;
    chain.push(next);
  }
}

function nextInChain(state: CollaborationState, findings: RunFindings, target: string): string | undefined {
  const finding = findings.find((f) => `F${f.id}` === target);
  if (finding?.supersededBy !== undefined) return `F${finding.supersededBy}`;
  return artifactSuccessor(state.artifacts, target)?.id;
}

/**
 * Where a blocking message's target stands against the revision the message was raised on:
 * unchanged (or unknown), revised, or replaced by a superseding finding or artifact. `reviews`
 * are the full-scope supporting reviews that settle the change: each reviewer's latest review of
 * the current revision, by nobody who owns a target in the chain, and none if any latest review
 * refutes it. Only a full check by someone with no stake in the work stands in for the requester.
 */
function blockerRevisionState(
  state: CollaborationState,
  findings: RunFindings,
  m: { target: string; revision?: string | undefined },
): { target: string; current: string; reviews: string[] } | undefined {
  if (!/^[FA]\d+$/.test(m.target)) return undefined;
  const chain = supersessionChain(state, findings, m.target);
  const target = chain.at(-1) ?? m.target;
  const info = blockerTargetInfo(state, findings, target);
  if (info === undefined || info.revision === m.revision) return undefined;
  if (target === m.target && m.revision === undefined) return undefined;
  const owners = new Set(chain.map((t) => blockerTargetInfo(state, findings, t)?.owner));
  const latest = new Map<string, ReviewRecord>();
  for (const r of state.reviews) if (r.target === target && r.revision === info.revision) latest.set(r.actor, r);
  const reviews = [...latest.values()].filter((r) => !owners.has(r.actor));
  const settles = reviews.every((r) => r.verdict !== "refutes")
    ? reviews.filter((r) => r.verdict === "supports" && !hasUncheckedScope(r.unchecked)).map((r) => r.id)
    : [];
  return { target, current: info.revision, reviews: settles };
}

/** How a blocking message's target changed: revised in place, or replaced by its successor. */
function changeText(m: { target: string }, revised: { target: string; current: string }): string {
  const at = `@${revised.current.slice(0, 12)}`;
  return revised.target === m.target ? `${m.target} was revised to ${at}` : `${m.target} was superseded by ${revised.target} (${at})`;
}

/**
 * At wind-down a blocking challenge whose target was revised after the challenge was raised, and
 * whose revised revision another member has reviewed, is auto-resolved: the owner published the
 * change and it was checked, so the challenge stops reading as a live dispute (#149). A revision
 * bump alone does not resolve it: with no review of the revised revision the challenge stays open
 * as fixed-awaiting-reattestation, so it cannot read as settled while acceptance reports that
 * revision unreviewed (#190). A challenge whose target is unchanged is left open, because at this
 * layer it cannot be told apart from a real unaddressed dispute. Call this once, at finalize,
 * before the acceptance freeze.
 */
export async function clearOrphanedBlockers(hordeDir: string, runId: string): Promise<number> {
  const state = collaborationState(hordeDir, runId);
  const findings = listFindingsForRun(hordeDir, runId);
  const clearances: Array<{ id: string; text: string; refs: string[] }> = [];
  for (const m of state.messages) {
    if (!m.blocking || m.state === "resolved") continue;
    const revised = blockerRevisionState(state, findings, m);
    if (revised && revised.reviews.length > 0) {
      clearances.push({ id: m.id, refs: [], text: `auto-resolved at wind-down: ${changeText(m, revised)} after the ${m.kind} was raised and ${revised.reviews.join(", ")} reviewed that revision, so the requested change is taken as made` });
    }
  }
  if (clearances.length === 0) return 0;
  await recordEvent({ hordeDir, runId, actor: "parent" }, "wind-down-clear", { payload: { clearances } });
  return clearances.length;
}

/** Freeze all synthesis inputs together after workers/repair sessions have exited. */
export function freezeAcceptance(hordeDir: string, runId: string, startIdeaId = 0): { status: string; hash: string; issues: string[] } {
  const report = loadCollaborationReport(hordeDir, runId, true);
  const findings = listFindingsForRun(hordeDir, runId);
  const ideas = listIdeas(hordeDir);
  const issues = [...report.issues];
  for (const idea of ideas.filter((i) => i.id > startIdeaId && [" ", "~"].includes(i.mark))) issues.push(`I${idea.id}: coverage incomplete`);
  const verifier = runVerifier(hordeDir, runId);
  const findingReviews = findings.map((f) => ({ target: `F${f.id}`, author: f.author, ...findingReviewState(f, report.state.reviews, report.state.messages) }));
  for (const check of findingReviews) {
    if (check.status === "unreviewed") issues.push(verifier && check.author === verifier
      ? `${check.target}: authored by the verifier and has no independent peer review; the verifier's own findings need a peer check before freeze`
      : `${check.target}: no independent review of the current revision`);
    // A review whose verdict is inconclusive records that the reviewer could not check the claim:
    // calling that "independently reviewed" overstated four findings in one run (#232).
    if (check.status === "limited") issues.push(onlyInconclusive(check.reviews)
      ? `${check.target}: reviewed inconclusively; the reviewer could not check the claim, so no independent support is established (see ${check.reviews.map((r) => r.id).join(", ")})`
      : `${check.target}: independently reviewed with limitations; full claim coverage is not established (see ${check.reviews.map((r) => r.id).join(", ")})`);
    if (check.status === "disputed") issues.push(`${check.target}: current revision has a refuting review`);
    // A full-scope review of the current revision answers an earlier partial verdict; anything short of
    // that leaves a non-reproducing arm named in it standing, so it stays on the acceptance (#207).
    const entry = findings.find((f) => `F${f.id}` === check.target);
    if (entry && !["full", "superseded"].includes(check.status)) {
      for (const r of carriedPartialReviews(entry, report.state.reviews)) {
        issues.push(`${check.target}: ${r.id} (${r.actor}) partially-supports an earlier revision (@${r.revision.slice(0, 12)}) and the amended revision has no review from ${r.actor} or full-scope review answering it; anything it recorded as not reproducing stands: ${oneLine(r.text, 160)}`);
      }
    }
  }
  for (const issue of missingResourcePaths(hordeDir, runId)) issues.push(issue);
  const coverage = coverageCounts(findingReviews);
  const runDir = path.join(hordeDir, "runs", runId);
  const snapshot = { report, findings, findingReviews, ideas, issues, notes: report.notes, limits: report.limits };
  const hash = hashText(JSON.stringify(snapshot));
  // Infra notes (e.g. an undelivered late blocker) record what happened without holding acceptance.
  const status = issues.length ? "incomplete" : "reviewed";
  const findingRevisions = new Map(findings.map((f) => [`F${f.id}`, findingRevision(f)]));
  writeFileAtomic(path.join(runDir, "COLLABORATION.md"), collaborationMarkdown(report, findingRevisions));
  writeFileAtomic(path.join(runDir, "ACCEPTANCE.json"), JSON.stringify({ ...snapshot, coverage, hash, status }, null, 2));
  const limitsSection = report.limits.length ? `\n\n## Accepted with limits\n\n${report.limits.map((l) => `- ${l}`).join("\n")}` : "";
  const notesSection = report.notes.length ? `\n\n## Infra notes (not counted against acceptance)\n\n${report.notes.map((n) => `- ${n}`).join("\n")}` : "";
  writeFileAtomic(path.join(runDir, "ACCEPTANCE.md"), `# Acceptance ${runId}\n\nStatus: ${status}\nSnapshot: ${hash}\nEvent sequence: ${report.sequence}\n${coverageLine(coverage, findings.length)}\n\n${issues.map((i) => `- ${i}`).join("\n")}${limitsSection}${notesSection}\n`);
  const dir = path.join(runDir, "snapshot");
  fs.mkdirSync(dir, { recursive: true });
  for (const name of LEDGER_NAMES) {
    const file = path.join(hordeDir, `${name}.md`);
    if (fs.existsSync(file)) writeFileAtomic(path.join(dir, `${name}.md`), fs.readFileSync(file, "utf8"));
  }
  return { status, hash, issues };
}
