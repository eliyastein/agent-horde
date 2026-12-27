import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { envNumber, errorMessage, formatUsd } from "../format.js";
import { postBoard } from "../ledger/board.js";
import { collaborationState, openMessages } from "../ledger/collaboration.js";
import { listFindingsForRun, pendingReviewsForMember } from "../ledger/findings.js";
import { reconcileOwnedIdeas } from "../ledger/ideas.js";
import { listResources } from "../ledger/resources.js";
import { cleanStopRequestedFor, clearHeartbeat, readHeartbeat } from "../ledger/run-signals.js";
import { resetMemberState, spawnMember } from "../member.js";
import type { MemberState } from "../member.js";
import { budgetShortfall, checkBudget } from "./budget.js";
import { hardStopMembers, settleCleanStop } from "./controls.js";
import { recordLifecycle } from "./lifecycle.js";
import { parkIfStagnant } from "./park.js";
import type { HordeRun, HordeState, Swarm } from "./types.js";
import { refreshRun, safeNotify } from "./ui.js";

/** A running member with no ledger write for this long is reset; 0 disables. */
const STALL_MS = envNumber("PI_HORDE_STALL_MS", 1_800_000);

/** Fresh-context resets allowed per member before its exit is left alone. */
const RESET_CAP = envNumber("PI_HORDE_RESET_CAP", 2);

/** Member exits that a fresh session may recover from; a user stop is never one. */
const RESETTABLE_CAUSES = new Set(["model_error", "no_output", "exit_nonzero"]);

/**
 * An `--until-stop` session that finished sooner than this is held back until it has been this
 * long since it started, so a member that keeps finding nothing to do cannot spin through
 * sessions, each paying the full prompt for nothing.
 */
const CONTINUE_COOLDOWN_MS = envNumber("PI_HORDE_CONTINUE_COOLDOWN_MS", 60_000);

const CONTINUE_REASON = "until-stop: earlier session finished";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/** What spawning and supervising a run's members needs beyond the run itself. */
export interface RunLaunch {
  state: HordeState;
  /** The swarm the run belongs to; a plain run is a swarm of one. */
  swarm: Swarm;
  run: HordeRun;
  ctx: ExtensionCommandContext;
  /** Per-member role instruction, indexed by member index - 1. */
  roles: string[];
}

/** Start one member process; resolves when it exits. */
export async function spawnOne(
  launch: RunLaunch,
  member: MemberState,
  onFirstOutput?: () => void,
  onProgress?: () => void,
): Promise<void> {
  const { run, ctx } = launch;
  const controller = new AbortController();
  run.controllers.set(member.name, controller);
  const onMasterAbort = (): void => controller.abort();
  run.controller.signal.addEventListener("abort", onMasterAbort);
  member.attempt ??= randomUUID();
  const role = launch.roles[member.index - 1];
  await recordLifecycle(run, "member-spawn", {
    member: member.name, attempt: member.attempt, role: role || undefined,
    resets: member.resets ?? 0, repairs: member.repairs ?? 0,
  });
  await spawnMember({
    member,
    run,
    cwd: ctx.cwd,
    // The run's model and thinking level are fixed at launch. A reset, continuation or repair
    // session spawned after the parent session switched model must not run on a different one
    // than the run recorded and its helpers use (#232).
    model: member.model ?? run.model,
    thinkingLevel: run.thinkingLevel,
    approve: ctx.isProjectTrusted(),
    signal: controller.signal,
    role: launch.roles[member.index - 1],
    onChange: () => { onProgress?.(); checkBudget(launch); refreshRun(run); },
    onSpawn: (proc) => run.procs.set(member.name, proc),
    onExit: () => {
      run.controller.signal.removeEventListener("abort", onMasterAbort);
      run.controllers.delete(member.name);
      run.procs.delete(member.name);
    },
    onAssistant: (text, refused) => run.sauron?.observe(member.name, text, refused),
    onFirstOutput,
  });
  run.sessionCosts = [...(run.sessionCosts ?? []), member.usage.cost];
  await recordLifecycle(run, "member-exit", {
    member: member.name, attempt: member.attempt, status: member.status, endCause: member.endCause,
    exitCode: member.exitCode, turns: member.turns, toolCalls: member.toolCalls,
    tokens: member.usage.input + member.usage.output, cacheRead: member.usage.cacheRead,
    cacheWrite: member.usage.cacheWrite, cost: member.usage.cost, partial: member.partial === true,
  });
}

/**
 * Why a member's exit should be answered with a fresh session, or undefined to
 * let it stay down. A user stop, a solve, a failed canary, or a pending clean
 * stop all mean the run is ending; the cap keeps a broken provider from being
 * retried forever.
 */
/**
 * A verifier that closes its session with high-importance findings by other members unreviewed
 * has not done its job, whatever its summary says. Its exit is answered with a fresh session
 * that is told which F# it owes, within the same reset cap as a crash.
 */
export function verificationBacklog(run: HordeRun, member: MemberState): string | undefined {
  if (member.name !== run.verifier || member.endCause !== "completed") return undefined;
  try {
    const owed = pendingReviewsForMember(run.hordeDir, run.id, member.name)
      .filter((finding) => ["critical", "high"].includes((finding.importance ?? "").toLowerCase()));
    if (!owed.length) return undefined;
    return `verification backlog: ${owed.map((finding) => `F${finding.id}`).join(", ")} unreviewed at close`;
  } catch {
    return undefined;
  }
}

/**
 * The member that independently reviews the verifier's own findings: the first non-verifier member.
 * The verifier cannot review what it authored, so without a designated backup its own load-bearing
 * findings would have no independent reviewer (#95 defect 2).
 */
export function backupReviewer(run: HordeRun): string | undefined {
  if (!run.verifier) return undefined;
  for (let index = 1; index <= run.count; index++) {
    const name = `member-${index}`;
    if (name !== run.verifier) return name;
  }
  return undefined;
}

/**
 * Symmetric to verificationBacklog: the backup reviewer owes an independent review of the
 * verifier's own critical/high findings. Routing them to a non-author (and re-spawning the backup
 * if it closed without doing so) is what keeps the verifier's load-bearing findings from ending
 * the run unverified. Reuses the "verification backlog" reason so the existing re-spawn prompt and
 * reset cap apply.
 */
export function authorBacklog(run: HordeRun, member: MemberState): string | undefined {
  if (!run.verifier || member.name !== backupReviewer(run) || member.endCause !== "completed") return undefined;
  try {
    const owed = pendingReviewsForMember(run.hordeDir, run.id, member.name)
      .filter((finding) => finding.author === run.verifier && ["critical", "high"].includes((finding.importance ?? "").toLowerCase()));
    if (!owed.length) return undefined;
    return `verification backlog: ${owed.map((finding) => `F${finding.id}`).join(", ")} unreviewed at close`;
  } catch {
    return undefined;
  }
}

/** Blocking requests addressed to the member that it has not answered and has not been reset for. */
function owedBlockers(run: HordeRun, member: MemberState): string[] {
  const served = new Set(run.backlogServed ?? []);
  return openMessages(collaborationState(run.hordeDir, run.id))
    .filter((m) => m.blocking && m.to === member.name && m.state !== "responded" && !served.has(`${member.name}:${m.id}`))
    .map((m) => m.id);
}

/**
 * A member that closes its session with blocking requests to it unanswered leaves the requesters
 * waiting on work only it can do: a proposer exited with two blocking requests to republish its
 * own document open, and the run spent nine minutes contesting the unchanged text. Its exit is
 * answered with one fresh session told which Q# it owes; each request triggers that once.
 */
export function blockingBacklog(run: HordeRun, member: MemberState): string | undefined {
  if (member.endCause !== "completed") return undefined;
  try {
    const owed = owedBlockers(run, member);
    return owed.length ? `blocking backlog: ${owed.join(", ")} unanswered at close` : undefined;
  } catch {
    // An unreadable event log is reported at finalize; it is no reason to restart a member.
    return undefined;
  }
}

function resetReasonForExit(launch: RunLaunch, member: MemberState): string | undefined {
  const { state, run } = launch;
  if (state.disposed || run.stopped || run.userStop || run.canary !== "ok") return undefined;
  if (member.stoppedBy !== undefined || cleanStopRequestedFor(run.hordeDir, run.id, member.name)) return undefined;
  // A pending proposal means the run is about to end, unless it runs until stopped. An unanswered
  // blocking request holds that proposal open, so its recipient still comes back to answer it.
  const windingDown = Boolean(run.solved && !run.untilStop);
  const backlog = blockingBacklog(run, member);
  if (windingDown && !backlog) return undefined;
  const reason = windingDown
    ? backlog
    : member.resetPending ??
      (RESETTABLE_CAUSES.has(member.endCause ?? "") ? member.endCause : undefined) ??
      verificationBacklog(run, member) ??
      authorBacklog(run, member) ??
      backlog;
  if (!reason) return run.untilStop && (member.endCause === "completed" || member.endCause === "no_work") ? CONTINUE_REASON : undefined;
  if ((member.resets ?? 0) >= RESET_CAP) {
    fs.appendFileSync(
      path.join(run.runDir, `${member.name}.log`),
      `[horde] reset cap reached (${reason})\n`,
    );
    return undefined;
  }
  return reason;
}

/**
 * What an earlier session left that the fresh one now answers for: its live findings, the
 * resources it holds, and requests still waiting on it. A fresh session told nothing reopened
 * adjacent ground as new ideas and left these without an owner checking them (#191).
 */
export function inheritedWork(run: HordeRun, name: string): string {
  try {
    const findings = listFindingsForRun(run.hordeDir, run.id).filter((f) => f.author === name && f.supersededBy === undefined).map((f) => `F${f.id}`);
    const resources = listResources(run.hordeDir).filter((r) => r.owner === name && (r.ownerRunId === undefined || r.ownerRunId === run.id)).map((r) => `R${r.id}`);
    const requests = openMessages(collaborationState(run.hordeDir, run.id)).filter((m) => m.to === name && m.state !== "responded").map((m) => m.id);
    const parts = [
      findings.length ? `findings ${findings.join(", ")} (amend or supersede any that no longer hold)` : "",
      resources.length ? `resources ${resources.join(", ")} (check they still run before relying on them)` : "",
      requests.length ? `requests ${requests.join(", ")} (answer them before new work)` : "",
    ].filter(Boolean);
    return parts.length ? ` The earlier session left you ${parts.join("; ")}.` : "";
  } catch {
    // An unreadable ledger is reported elsewhere; the reset still goes ahead.
    return "";
  }
}

/** Tell the board the member continues its own session; nothing is released. */
async function announceResume(run: HordeRun, member: MemberState, reason: string): Promise<{ released: number[]; closed: number[] }> {
  await postBoard(run.hordeDir, "parent", `${member.name} resumes its own session (${reason}); its claims stand.`);
  return { released: [], closed: [] };
}

/** Release the member's ideas and tell the board a fresh session replaces it. */
async function releaseForReset(
  run: HordeRun,
  member: MemberState,
  reason: string,
): Promise<{ released: number[]; closed: number[] }> {
  let released: number[] = [];
  let closed: number[] = [];
  try {
    const result = await reconcileOwnedIdeas(run.hordeDir, run.id, [member.name]);
    released = result.released;
    closed = result.closed.map((item) => item.id);
    const releasedText = released.map((id) => `#${id}`).join(", ") || "none";
    const closedText =
      result.closed.map((item) => `#${item.id} (F${item.findingId})`).join(", ") || "none";
    const head = reason === CONTINUE_REASON
      ? `${member.name} finished and continues in a fresh session (${run.id} runs until stopped)`
      : `reset ${member.name} (${reason})`;
    await postBoard(
      run.hordeDir,
      "parent",
      `${head}: released ${releasedText}; closed ${closedText}. ` +
        `A fresh session of ${member.name} starts now; earlier claims by ${member.name} ` +
        "are void.",
    );
  } catch (error) {
    safeNotify(
      run,
      `horde ${run.id}: reset of ${member.name} could not reconcile ideas (${errorMessage(error)})`,
      "error",
    );
  }
  return { released, closed };
}

/**
 * A member whose session the provider refused stays down: the same task, role and model would be
 * declined again, and each attempt pays the full first-turn prompt. Its ideas go back to the pool
 * so another member can take them, and the board says why no replacement starts.
 */
async function standDownRefused(run: HordeRun, member: MemberState): Promise<void> {
  fs.appendFileSync(path.join(run.runDir, `${member.name}.log`), "[horde] refused by the provider; not reset\n");
  try {
    const { released } = await reconcileOwnedIdeas(run.hordeDir, run.id, [member.name]);
    await postBoard(
      run.hordeDir,
      "parent",
      `${member.name} stays down: the provider refused its request, and a fresh session would send the same one. ` +
        `Released ${released.map((id) => `#${id}`).join(", ") || "none"}; earlier claims by ${member.name} are void.`,
    );
  } catch (error) {
    safeNotify(run, `horde ${run.id}: could not release the ideas of ${member.name} (${errorMessage(error)})`, "error");
  }
  safeNotify(run, `horde ${run.id}: ${member.name} was refused by the provider; not reset`, "warning");
}

/** A member that ended its session having called no tool filed nothing; it stays down, not reset. */
async function standDownNoWork(run: HordeRun, member: MemberState): Promise<void> {
  fs.appendFileSync(path.join(run.runDir, `${member.name}.log`), "[horde] ended with no tool calls; not reset\n");
  try {
    const { released } = await reconcileOwnedIdeas(run.hordeDir, run.id, [member.name]);
    await postBoard(
      run.hordeDir,
      "parent",
      `${member.name} stays down: its session ended without calling any tool, so it filed no work. ` +
        `Released ${released.map((id) => `#${id}`).join(", ") || "none"}; earlier claims by ${member.name} are void.`,
    );
  } catch (error) {
    safeNotify(run, `horde ${run.id}: could not release the ideas of ${member.name} (${errorMessage(error)})`, "error");
  }
  safeNotify(run, `horde ${run.id}: ${member.name} ended with no tool calls; not reset`, "warning");
}

/**
 * Replace a dead or stalled member with a fresh-context session of the same
 * name. Runs only after the old process has closed, so the ledger reconcile
 * never races a live writer.
 */
/** Above this context size a resumed session costs more per turn than a fresh one re-reading the ledgers. */
const RESUME_MAX_CONTEXT = 100_000;

/**
 * A member that finished its session but still owes a reply or a review is sent back into that
 * same session, which already holds the work the request is about. A fresh session threw that
 * context away: one reset for a single blocking request discarded 147 turns and about a quarter of
 * a run's tokens, then spent its own budget re-reading the ledgers (#191). A crash, a stall or a
 * large context still gets a fresh session.
 */
export function resumeMessage(member: MemberState, reason: string): string | undefined {
  const blocking = reason.startsWith("blocking backlog");
  if (!blocking && !reason.startsWith("verification backlog")) return undefined;
  if (member.endCause !== "completed" || member.contextTokens === undefined || member.contextTokens > RESUME_MAX_CONTEXT) return undefined;
  const task = blocking
    ? "Answer the blocking requests it names: read 'horde inbox', make the correction each one names, republish or amend, and respond with the current revision."
    : "Review the findings it names, with any verdict and an honest unchecked scope.";
  return `The parent reopened your session: it ended with ${reason}. ${task} Then stop.`;
}

async function performReset(run: HordeRun, member: MemberState, reason: string): Promise<void> {
  const resume = resumeMessage(member, reason);
  member.resets = (member.resets ?? 0) + 1;
  fs.appendFileSync(
    path.join(run.runDir, `${member.name}.log`),
    `[horde] reset ${member.resets}: ${reason}\n`,
  );
  if (reason.startsWith("blocking backlog")) {
    run.backlogServed = [...(run.backlogServed ?? []), ...owedBlockers(run, member).map((id) => `${member.name}:${id}`)];
  }
  // A resumed session keeps its claims: it is the same session, not a replacement.
  const { released, closed } = resume ? await announceResume(run, member, reason) : await releaseForReset(run, member, reason);
  run.resets.push({
    member: member.name,
    reason,
    at: Date.now(),
    released,
    closed,
    ...(resume ? { resumed: true } : {}),
    turns: member.turns,
    toolCalls: member.toolCalls,
    tokens: member.usage.input + member.usage.output,
  });
  await recordLifecycle(run, "member-reset", { member: member.name, reason, released, closed, resets: member.resets, ...(resume ? { resumed: true } : {}) });
  if (resume) {
    clearHeartbeat(run.runDir, member.name);
    resetMemberState(member);
    member.resume = resume;
    safeNotify(run, `horde ${run.id}: ${member.name} resumes its session (${reason})`, "warning");
    refreshRun(run);
    return;
  }
  member.resetNote =
    `You replace an earlier session of ${member.name} that was reset for ${reason}; ` +
    "its ideas were released. Read BOARD.md and FINDINGS.md before claiming." +
    inheritedWork(run, member.name) +
    (reason.startsWith("verification backlog") ? " Review the findings named above, with any verdict and an honest unchecked scope, before anything else." : "") +
    (reason.startsWith("blocking backlog") ? " Answer the blocking requests named above before anything else: read 'horde inbox', make the correction each one names, republish or amend, and respond with the current revision." : "");
  clearHeartbeat(run.runDir, member.name);
  resetMemberState(member);
  safeNotify(run, `horde ${run.id}: reset ${member.name} (${reason})`, "warning");
  refreshRun(run);
}

/**
 * `--until-stop`: a member that finished its session gets a fresh one. Not a recovery, so it
 * counts against no cap and is not a reset in the report; the cooldown keeps a member that
 * finds nothing to do from spinning.
 */
async function performContinue(run: HordeRun, member: MemberState): Promise<boolean> {
  const elapsed = Date.now() - member.startedAt;
  if (elapsed < CONTINUE_COOLDOWN_MS) await sleep(CONTINUE_COOLDOWN_MS - elapsed);
  // A stop during the cooldown leaves the member as it ended: finished, not killed.
  if (run.stopped || member.stoppedBy !== undefined) return false;
  member.continuations = (member.continuations ?? 0) + 1;
  fs.appendFileSync(
    path.join(run.runDir, `${member.name}.log`),
    `[horde] continue ${member.continuations}: ${CONTINUE_REASON}\n`,
  );
  const { released, closed } = await releaseForReset(run, member, CONTINUE_REASON);
  await recordLifecycle(run, "member-continue", { member: member.name, released, closed, continuations: member.continuations });
  member.resetNote =
    `You are a fresh session of ${member.name}; its earlier session finished and its claims were released. ` +
    "Read BOARD.md, FINDINGS.md and ANSWER.md if present, then add ideas that extend, stress-test, or deepen the work, claim them, and pursue them.";
  clearHeartbeat(run.runDir, member.name);
  resetMemberState(member);
  safeNotify(run, `horde ${run.id}: ${member.name} finished; continuing in a fresh session`, "info");
  refreshRun(run);
  return true;
}

/**
 * `--budget` admission: a fresh session that the budget left above the reserve cannot pay for is
 * not started. The member stays down as it ended and the event records why.
 */
async function skipUnfunded(launch: RunLaunch, member: MemberState, reason: string): Promise<boolean> {
  const { run, swarm } = launch;
  const short = budgetShortfall(swarm);
  if (!short) return false;
  const continuation = reason === CONTINUE_REASON;
  const kind = continuation ? "continuation" : "reset";
  const note = `${formatUsd(short.remaining)} left above the reserve, a session averages ${formatUsd(short.estimate)}`;
  fs.appendFileSync(path.join(run.runDir, `${member.name}.log`), `[horde] ${kind} not started: budget (${note})\n`);
  run.budgetSkipped = [...(run.budgetSkipped ?? []), `${member.name} (${kind})`];
  await recordLifecycle(run, continuation ? "member-continue" : "member-reset", {
    member: member.name, skipped: "budget", reason, remaining: short.remaining, estimate: short.estimate,
  });
  safeNotify(run, `horde ${run.id}: ${member.name} not restarted, budget (${note})`, "warning");
  refreshRun(run);
  return true;
}

/**
 * Resolves only when the member is down for good, so the fan-out's
 * Promise.all cannot finalize the run while a replacement is running.
 */
export async function superviseMember(
  launch: RunLaunch,
  member: MemberState,
  first: Promise<void>,
): Promise<void> {
  const { run } = launch;
  try {
    await superviseSessions(launch, member, first);
  } finally {
    run.settled = (run.settled ?? new Set()).add(member.name);
  }
}

async function superviseSessions(launch: RunLaunch, member: MemberState, first: Promise<void>): Promise<void> {
  const { state, run } = launch;
  let exited = first;
  for (;;) {
    await exited;
    settleCleanStop(run);
    const reason = resetReasonForExit(launch, member);
    if (!reason && member.endCause === "refused" && !state.disposed && !run.stopped) await standDownRefused(run, member);
    if (!reason && member.endCause === "no_work" && !state.disposed && !run.stopped) await standDownNoWork(run, member);
    if (!reason || state.disposed) return;
    if (reason === CONTINUE_REASON && (await parkIfStagnant(state, run, member)) === "down") return;
    if (await skipUnfunded(launch, member, reason)) return;
    if (reason === CONTINUE_REASON) {
      if (!(await performContinue(run, member))) return;
    } else {
      await performReset(run, member, reason);
    }
    if (run.stopped || member.stoppedBy !== undefined || state.disposed) {
      // A stop landed during the reset: leave the member down, not "starting".
      member.status = "stopped";
      member.endCause = "killed";
      member.endedAt = Date.now();
      return;
    }
    exited = spawnOne(launch, member);
  }
}

/**
 * The last moment a member showed it was alive: a ledger write (its heartbeat) or any streamed
 * session event (a tool call, an assistant message). A member probing through the shell for
 * minutes writes no ledger but keeps streaming events, so it is working, not stalled; only a member
 * with neither for STALL_MS is drifting or hung (#159).
 */
export function memberLiveness(heartbeat: number | undefined, lastActivityAt: number | undefined, startedAt: number): number {
  return Math.max(heartbeat ?? startedAt, lastActivityAt ?? 0);
}

/**
 * A running member with no ledger write and no streamed session event for STALL_MS is drifting or
 * hung. Mark it and kill it; the supervise loop turns the kill into a reset.
 */
function checkStalls(run: HordeRun): void {
  if (run.stopped || (run.solved && !run.untilStop)) return;
  const now = Date.now();
  for (const member of run.members) {
    if (member.status !== "running" || member.paused || member.resetPending) continue;
    if ((member.resets ?? 0) >= RESET_CAP) continue;
    const last = memberLiveness(readHeartbeat(run.runDir, member.name), member.lastActivityAt, member.startedAt);
    if (now - last <= STALL_MS) continue;
    const minutes = Math.round((now - last) / 60_000);
    member.resetPending = `stalled: no activity for ${minutes}m`;
    hardStopMembers(run, [member.name]);
  }
}

export function startStallWatch(run: HordeRun): void {
  if (STALL_MS <= 0) return;
  run.stallTimer = setInterval(() => checkStalls(run), Math.min(30_000, Math.max(250, STALL_MS / 4)));
  run.stallTimer.unref?.();
}
