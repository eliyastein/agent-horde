import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { inboxFor } from "../tool/inbox.js";
import { collaborationState, openMessages } from "../ledger/collaboration.js";
import type { CollaborationState, PeerMessage } from "../ledger/collaboration.js";
import { recordEvent } from "../ledger/events.js";
import { clearCleanStop, readCleanStop, REPAIR_CAP_LABEL, writeCleanStop } from "../ledger/run-signals.js";
import type { EventContext } from "../ledger/events.js";
import { recordPhase } from "./lifecycle.js";
import { envNumber } from "../format.js";
import { resetMemberState, USAGE_KEYS } from "../member.js";
import type { MemberState } from "../member.js";
import { formatUsd } from "../format.js";
import { totalUsage } from "../prompt.js";
import { budgetShortfall, swarmSpend } from "./budget.js";
import { hardStopMembers, stopLabelFor } from "./controls.js";
import { scheduleCollaboration, stopReason } from "./schedule.js";
import { safeNotify } from "./ui.js";
import { spawnOne } from "./supervise.js";
import type { RunLaunch } from "./supervise.js";
import type { HordeRun } from "./types.js";

/**
 * Blockers and independent checks take precedence over administrative exchanges. A request to
 * validate the pending answer decides the run's outcome, so it ranks with the blockers. The
 * parent's request to republish an artifact against a moved dependency ranks ahead of reviews:
 * the review of a revision about to be replaced is spent on text that will not ship.
 */
export function repairPriority(message: PeerMessage): number {
  if (message.blocking || message.target === "answer") return 0;
  if (message.sender === "parent" && message.kind === "handoff" && /^A\d+$/.test(message.target) && message.state !== "responded") return 1;
  if (message.kind === "review-request" && /^[AF]\d+$/.test(message.target)) return 2;
  if (message.state === "responded") return 3;
  return 4;
}

/** The repair phase's scheduling state, shared by every round. */
interface RepairPhase {
  launch: RunLaunch;
  floors: RepairFloors;
  /**
   * Threads a member's completed attempts left exactly as they found them, by member then
   * message id: the signature the thread was stuck at and how many consecutive attempts left it
   * there. The thread is held back from that member once the count reaches `UNMOVED_ATTEMPTS`,
   * until its signature changes, which only another member's action or a new response can cause.
   */
  stalled: Map<string, Map<string, UnmovedThread>>;
  /**
   * Set for the one round that follows a budget stop: the dollars this run may still spend and
   * what its attempts have spent of them. Attempts are then admitted and capped in dollars.
   */
  usd?: { pool: number; spent: number } | undefined;
}

interface UnmovedThread {
  signature: string;
  attempts: number;
}

/**
 * Completed attempts that may leave a thread untouched before it is held. One miss is routine: a
 * member that answered the rest of its queue, or re-answered the task, often clears the thread on
 * its next attempt within seconds. Two misses on the same signature are the loop this guards.
 */
const UNMOVED_ATTEMPTS = 2;

function memberContext(phase: RepairPhase, member: MemberState): EventContext {
  return { hordeDir: phase.launch.run.hordeDir, runId: phase.launch.run.id, actor: member.name };
}

/**
 * What an attempt can change on a thread: its state and the revision it was answered with.
 * Delivery receipts and a re-worded response on the same revision are not progress, so neither
 * the inbox read of a fresh attempt nor a recipient repeating itself re-qualifies a thread.
 */
function threadSignature(m: PeerMessage): string {
  return `${m.state}:${m.responseRevision ?? ""}:${m.responseTarget ?? ""}`;
}

function isStalled(phase: RepairPhase, member: MemberState, m: PeerMessage): boolean {
  const unmoved = phase.stalled.get(member.name)?.get(m.id);
  return unmoved !== undefined && unmoved.signature === threadSignature(m) && unmoved.attempts >= UNMOVED_ATTEMPTS;
}

/** The threads currently held back from the member, in inbox order. */
function heldThreads(phase: RepairPhase, member: MemberState): string[] {
  return inboxFor(memberContext(phase, member)).filter((m) => isStalled(phase, member, m)).map((m) => m.id);
}

/** The threads an attempt for the member would be handed: its inbox minus the threads held back. */
function queueFor(phase: RepairPhase, member: MemberState): PeerMessage[] {
  return inboxFor(memberContext(phase, member)).filter((m) => !isStalled(phase, member, m))
    .sort((a, b) => repairPriority(a) - repairPriority(b) || a.createdAt.localeCompare(b.createdAt));
}

/**
 * Counts, per thread, the consecutive completed attempts that left it as they found it; a thread
 * the attempt moved starts over. A killed attempt counts nothing: it may have been about to act;
 * a clean attempt that called no tool (no_work) acted on nothing and counts like a completed one.
 * Returns the ids this attempt left unchanged.
 */
function noteUnchanged(phase: RepairPhase, member: MemberState, queue: PeerMessage[]): string[] {
  if (member.endCause !== "completed" && member.endCause !== "no_work") return [];
  const after = new Map(inboxFor(memberContext(phase, member)).map((m) => [m.id, threadSignature(m)]));
  const unmoved = phase.stalled.get(member.name) ?? new Map<string, UnmovedThread>();
  const unchanged: string[] = [];
  for (const m of queue) {
    const signature = threadSignature(m);
    if (after.get(m.id) !== signature) { unmoved.delete(m.id); continue; }
    const previous = unmoved.get(m.id);
    unmoved.set(m.id, { signature, attempts: previous?.signature === signature ? previous.attempts + 1 : 1 });
    unchanged.push(m.id);
  }
  phase.stalled.set(member.name, unmoved);
  return unchanged;
}

/**
 * Once every thread in the member's inbox is one its own completed attempt could not move, later
 * rounds skip the member and its threads drop out of the demand that sizes the shares, until
 * another member changes one. Recorded so the post-mortem sees why the member stopped appearing.
 */
async function recordStalled(phase: RepairPhase, member: MemberState): Promise<void> {
  const held = heldThreads(phase, member);
  if (!held.length || queueFor(phase, member).length) return;
  const { run } = phase.launch;
  run.repairStalled = [...new Set([...(run.repairStalled ?? []), member.name])];
  await recordEvent({ ...memberContext(phase, member), actor: "parent", attempt: "scheduler" }, "repair-skipped", { payload: { reason: "no-progress", members: [{ member: member.name, messages: held }] } });
}

/**
 * What a queue costs in floors: one cold session covers the administrative threads in it, and
 * each review request or blocking challenge is an inspect/attach/review cycle of about a floor
 * on its own. A seven-handoff queue and a one-review queue both demand one unit; a queue holding
 * three reviews demands three, so its share is sized to the work rather than to the member.
 */
export function repairDemand(queue: PeerMessage[]): number {
  const checks = queue.filter((m) => m.blocking || m.target === "answer" || (m.kind === "review-request" && /^[AF]\d+$/.test(m.target))).length;
  return Math.max(1, checks);
}

/**
 * The final step of the critical path: a re-validation of the run's answer. While such an attempt
 * is still queued, one token-and-time floor is held back from the attempts ahead of it, so a
 * lower-priority repair cannot spend the budget the last reattestation needs to clear acceptance.
 */
export function isRevalidation(queue: PeerMessage[]): boolean {
  return queue.some((m) => m.target === "answer");
}

/**
 * Threads the scheduler can close without spawning a worker, once the answer is validated. A
 * confirmation response binds to the proposal revision it confirms (`responseRevision`), so a
 * non-blocking response at the validated revision is an acknowledgment awaiting closure, not work:
 * the review it carried is already recorded in the ledger and closing the thread does not touch
 * acceptance. A blocking thread (a revision is demanded), a thread still awaiting its recipient's
 * response, or a response bound to a different revision is left for a worker to handle (#103).
 */
export function bookkeepingClosures(
  state: CollaborationState,
  solvedRevision: string | undefined,
): PeerMessage[] {
  if (!solvedRevision) return [];
  return openMessages(state).filter(
    (m) => m.state === "responded" && !m.blocking && m.responseRevision === solvedRevision,
  );
}

/**
 * Resolve the bookkeeping threads a validated answer leaves behind, so the scheduler does not
 * respawn their senders to acknowledge a response that changed nothing. Skipped on a forced stop,
 * which retains unresolved debt. Returns the number of threads closed.
 */
async function closeConfirmedBookkeeping(phase: RepairPhase): Promise<number> {
  const { run } = phase.launch;
  if (!run.solved || !run.solvedValidatedBy || stopReason(phase.launch)) return 0;
  const closeable = bookkeepingClosures(collaborationState(run.hordeDir, run.id), run.solved.revision);
  const ctx: EventContext = { hordeDir: run.hordeDir, runId: run.id, actor: "parent", attempt: "scheduler" };
  for (const m of closeable) {
    await recordEvent(ctx, "repair-closed", {
      payload: {
        transition: {
          id: m.id,
          state: "resolved",
          text: "Closed by the scheduler: a response at the validated answer revision needs no repair worker.",
        },
        reason: "answer-confirmed",
      },
      parents: [m.id],
    });
  }
  return closeable.length;
}

/**
 * Floors to hold back from the attempt about to run so a lower-priority repair cannot leave the
 * critical path's last reattestation unfunded: the obligation size of a still-queued answer
 * re-validation (one read plus one review/reattest per demand unit), none when the re-validation is
 * itself next or none is queued. `next` is the queue about to be funded; `pending` is every queue
 * still waiting.
 */
export function reserveRevalidationFloors(next: PeerMessage[], pending: PeerMessage[][]): number {
  if (isRevalidation(next)) return 0;
  const reval = pending.find((queue) => isRevalidation(queue));
  return reval ? revalidationUnits(reval) : 0;
}

/**
 * The critical path inside a re-validator's queue: each answer thread plus one review or reattest
 * it leads to. The rest of that queue is ordinary repair work paid from its share. Sizing the
 * obligation by the whole queue let one five-unit re-validator claim 200k of a 320k budget and
 * reserved 160k for the next, so the owner of a blocked artifact was skipped (#173).
 */
export function revalidationUnits(queue: PeerMessage[]): number {
  const answers = queue.filter((m) => m.target === "answer").length;
  return Math.min(repairDemand(queue), answers + 1);
}

/**
 * The token (or time) target for the attempt about to run. The critical-path answer re-validation is
 * sized by its obligation - one read of the named target plus one review/reattest per demand unit -
 * capped by what remains, instead of a residual share a lower-priority queue could dilute below the
 * work. Every other attempt keeps its plain share. The caller still admits the attempt at a single
 * floor, so a raised target never skips the critical path when one floor is affordable.
 */
export function repairTarget(queue: PeerMessage[], share: number, remaining: number, floor: number, units: number): number {
  if (!isRevalidation(queue)) return share;
  return Math.max(share, Math.min(remaining, floor * Math.min(units, revalidationUnits(queue))));
}

/** The reservation a share is cut from: every pending unit plus up to two correction/recheck turns. */
function reservedUnits(pendingUnits: number, laterRounds: number): number {
  return Math.max(1, pendingUnits) + Math.min(2, Math.max(0, laterRounds));
}

/** This attempt's share of what remains, in proportion to its demand against every pending unit. */
export function repairShare(remaining: number, pendingUnits: number, laterRounds: number, units = 1): number {
  return Math.max(0, Math.floor((remaining * units) / reservedUnits(pendingUnits, laterRounds)));
}

/**
 * The clock is split only among the attempts the token budget can still pay for. Reserving time
 * for members the token floor will skip anyway shrank every attempt to a share nobody could use.
 */
export function repairTimeShare(remainingMs: number, pendingUnits: number, laterRounds: number, fundable: number, units = 1): number {
  const divisor = Math.min(reservedUnits(pendingUnits, laterRounds), Math.max(1, fundable));
  return Math.max(0, Math.min(remainingMs, Math.floor((remainingMs * units) / divisor)));
}

/**
 * A fresh repair session pays the full system prompt, tool schemas, task and queued inbox before
 * it can act: about 20k input+output tokens over five turns on deepseek for a queue of two to
 * four threads, and the better part of a minute to read, inspect, attach and review. A share
 * below either floor is killed before it acts, so each attempt gets at least the floor and
 * lower-priority members go unserved instead.
 */
export function repairAllowance(share: number, remaining: number, floor: number): number | undefined {
  if (remaining < Math.max(1, floor)) return undefined;
  return Math.max(share, floor);
}

export interface RepairFloors {
  tokens: number;
  ms: number;
}

export function repairFloors(): RepairFloors {
  return {
    tokens: Math.max(0, envNumber("PI_HORDE_REPAIR_MIN_TOKENS", 40_000)),
    ms: Math.max(0, envNumber("PI_HORDE_REPAIR_MIN_MS", 60_000)),
  };
}

/** Turns one repair attempt may take before it is stopped. */
export function repairTurnCap(): number {
  return Math.max(1, envNumber("PI_HORDE_REPAIR_TURNS", 40));
}

/** Demand units a default budget funds at the floor; the overrides name flat totals instead. */
const FUNDED_UNITS = 6;

export interface RepairBudget {
  tokens: number;
  ms: number;
  /** Turns per attempt: one that has not finished its inbox read by then will not finish with more. */
  turns: number;
  queued: number;
}

/**
 * Totals follow the queues: one floor per demand unit across the queued members up to
 * `FUNDED_UNITS`, plus the two correction/recheck shares that `repairShare` reserves for later
 * rounds, unless `PI_HORDE_REPAIR_TOKENS` or `PI_HORDE_REPAIR_MS` names a flat total. A flat 50k
 * tokens funded two attempts in an eight-member run and skipped six members with queued work;
 * one floor per member gave a one-review verifier and a seven-thread owner the same 60 seconds.
 */
export function repairBudget(demands: number[], floors: RepairFloors, rounds: number): RepairBudget {
  const units = demands.reduce((sum, demand) => sum + demand, 0);
  const funded = Math.min(Math.max(1, units), FUNDED_UNITS) + Math.min(2, Math.max(0, rounds - 1));
  return {
    tokens: Math.max(0, envNumber("PI_HORDE_REPAIR_TOKENS", floors.tokens * funded)),
    ms: Math.max(0, envNumber("PI_HORDE_REPAIR_MS", floors.ms * funded)),
    turns: repairTurnCap(),
    queued: demands.length,
  };
}

type SkipReason = "insufficient-budget" | "insufficient-time" | "run-budget" | "revalidation-reserved" | "stopped-by-user";

/**
 * A member the user stopped by name stays down through repair. In the round after a budget stop
 * every member carries the budget stop's label, which is not a stop of that member by the user.
 */
function stoppedByUser(run: HordeRun, member: MemberState): boolean {
  return member.stoppedBy !== undefined && !(run.budgetRepair && member.stoppedBy === stopLabelFor("budget"));
}

async function recordSkipped(phase: RepairPhase, pending: MemberState[], reason: SkipReason, detail: Record<string, number>): Promise<void> {
  const { run } = phase.launch;
  const ctx = { hordeDir: run.hordeDir, runId: run.id, actor: "parent", attempt: "scheduler" };
  const members = pending.map((member) => ({ member: member.name, messages: queueFor(phase, member).map((m) => m.id) }))
    .filter((entry) => entry.messages.length);
  if (!members.length) return;
  const names = members.map((entry) => entry.member);
  if (reason === "stopped-by-user") run.repairStopped = [...new Set([...(run.repairStopped ?? []), ...names])];
  else run.repairSkipped = [...new Set([...(run.repairSkipped ?? []), ...names])];
  await recordEvent(ctx, "repair-skipped", { payload: { reason, ...detail, members } });
}

/**
 * `--budget` admission: when what is left above the wrap-up reserve cannot pay for one more
 * session, no further repair attempt starts. Returns true when the members were refused.
 */
async function refuseUnfunded(phase: RepairPhase, unserved: MemberState[]): Promise<boolean> {
  const { run, swarm } = phase.launch;
  const short = budgetShortfall(swarm);
  if (!short) return false;
  run.budgetSkipped = [...(run.budgetSkipped ?? []), ...unserved.map((member) => `${member.name} (repair)`)];
  await recordSkipped(phase, unserved, "run-budget", { remaining: short.remaining, estimate: short.estimate });
  return true;
}

interface RepairLimits {
  tokens: number;
  turns: number;
  /** Dollar cap of an attempt in the round after a budget stop. */
  usd?: number | undefined;
}

/** What the attempt's first turn cost, so the token floor can be tuned from data. */
interface FirstTurnCost {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * How much of its allowance a repair attempt keeps for wrapping up: a few turns at its own average
 * cost per turn, and a quarter of its time share up to a minute.
 */
const REPAIR_WRAP_UP = { turns: 3, timeShare: 0.25, maxMs: 60_000 };

type RepairStop = NonNullable<MemberState["repairStopReason"]>;

/**
 * The limits of one repair attempt. Its token, turn and time allowances are hard: reaching one
 * kills it, as does a run stop. Shortly before, while the allowance still covers a few turns, the
 * member is asked to wrap up through the same clean-stop sentinel a run stop uses, so it responds
 * to what it worked on and summarizes; `repair-end` records that as `wrapUp`. An attempt killed at the allowance with no warning was cut
 * off mid-call with no summary and no response, so the spend bought nothing (#173).
 */
function repairCap(launch: RunLaunch, member: MemberState, allowance: RepairLimits & { ms: number }, deadline: number) {
  const { run } = launch;
  const spent = (): number => member.usage.input + member.usage.output;
  const overUsd = (extraTurns: number): boolean =>
    allowance.usd !== undefined && member.usage.cost + (member.turns > 0 ? (member.usage.cost / member.turns) * extraTurns : 0) >= allowance.usd;
  const wrapBy = deadline - Math.min(REPAIR_WRAP_UP.maxMs, Math.ceil(allowance.ms * REPAIR_WRAP_UP.timeShare));
  const wrapTurns = Math.max(1, allowance.turns - REPAIR_WRAP_UP.turns);
  let asked: RepairStop | undefined;
  let killed = false;
  const log = (line: string) => fs.appendFileSync(path.join(run.runDir, `${member.name}.log`), `${line}; allowance=${JSON.stringify(allowance)}; observed tokens=${spent()} turns=${member.turns}\n`);
  const kill = (reason: RepairStop) => {
    if (killed) return;
    killed = true;
    member.repairStopReason = reason;
    log(`[horde] repair stop: ${reason}`);
    hardStopMembers(run, [member.name]);
  };
  const ask = (reason: RepairStop) => {
    asked = reason;
    log(`[horde] repair cap near: ${reason}; asked to wrap up`);
    writeCleanStop(run.runDir, { runId: run.id, members: [member.name], at: new Date().toISOString(), label: REPAIR_CAP_LABEL });
  };
  const check = () => {
    if (killed) return;
    const reason = stopReason(launch);
    if (reason) return kill(reason);
    if (overUsd(0)) return kill("budget");
    if (spent() >= allowance.tokens) return kill("tokens");
    if (member.turns >= allowance.turns) return kill("turns");
    if (Date.now() >= deadline) return kill("time");
    if (asked) return;
    const turnCost = member.turns > 0 ? spent() / member.turns : 0;
    if (member.turns > 0 && overUsd(REPAIR_WRAP_UP.turns)) ask("budget");
    else if (member.turns > 0 && spent() + turnCost * REPAIR_WRAP_UP.turns >= allowance.tokens) ask("tokens");
    else if (member.turns >= wrapTurns) ask("turns");
    else if (Date.now() >= wrapBy) ask("time");
  };
  const dispose = () => {
    if (readCleanStop(run.runDir)?.label === REPAIR_CAP_LABEL) clearCleanStop(run.runDir);
  };
  return { check, kill, dispose, asked: () => asked };
}

/**
 * A finished worker receives a fresh, bounded attempt with a precise evidence handoff. The time
 * share is the allowance recorded and the deadline is derived from it once, so the record cannot
 * read a millisecond under the floor the share was raised to.
 */
async function repairMember(phase: RepairPhase, member: MemberState, ms: number, limits: RepairLimits): Promise<void> {
  const { launch, floors } = phase;
  const { run } = launch;
  const ctx = memberContext(phase, member);
  const queue = queueFor(phase, member);
  if (!queue.length || stopReason(launch) || stoppedByUser(run, member)) return;
  const prior = { turns: member.turns, toolCalls: member.toolCalls, usage: { ...member.usage }, startedAt: member.startedAt };
  // Snapshot the discovery session before the first repair overwrites it, so a killed repair
  // attempt does not relabel a completed discovery in the report.
  member.discovery ??= { finalText: member.finalText, endCause: member.endCause, summaryIncomplete: member.summaryIncomplete };
  resetMemberState(member);
  member.repairs = (member.repairs ?? 0) + 1;
  member.repairStopReason = undefined;
  member.attempt = randomUUID();
  const deadline = Date.now() + ms;
  const allowance = { ...limits, ms };
  let firstTurn: FirstTurnCost | undefined;
  member.resetNote = `Repair attempt ${member.repairs}. Discovery is closed. Budget: about ${allowance.tokens} input+output tokens, ${allowance.turns} turns and ${allowance.ms}ms. ` +
    `Read horde inbox and referenced evidence. Work in this priority order: ${queue.map((m) => `${m.id} ${m.target} (${m.state})`).join(", ")}. ` +
    "Handle blockers and artifact reviews before administrative threads. For review requests, independently check the current revision against its artifact kind and criteria and record evidence plus a scoped review. " +
    "For corrections, repair, publish, and respond with the current hash. Requesters recheck and resolve or defer with evidence. Preserve unchecked limits. Do not reopen unrelated work.";
  const spent = (): number => member.usage.input + member.usage.output;
  const cap = repairCap(launch, member, allowance, deadline);
  const halt = cap.kill;
  const check = () => {
    if (firstTurn === undefined && member.turns > 0) {
      const { input, output, cacheRead, cacheWrite } = member.usage;
      firstTurn = { turns: member.turns, input, output, cacheRead, cacheWrite };
    }
    cap.check();
  };
  const timeout = setTimeout(check, Math.max(1, deadline - Date.now()));
  const watchdog = setInterval(check, 100);
  try {
    const held = heldThreads(phase, member);
    await recordEvent({ ...ctx, attempt: member.attempt }, "repair-start", { payload: { messages: queue.map((m) => m.id), demand: repairDemand(queue), prior, allowance, floors, ...(held.length ? { held } : {}) } });
    if (stopReason(launch) || Date.now() >= deadline) {
      halt(stopReason(launch) ?? "time");
      member.status = "stopped";
      member.endCause = "killed";
      member.endedAt = Date.now();
    } else {
      // Enforce a share on every usage update, rather than waiting for the next poll.
      await spawnOne(launch, member, undefined, check);
    }
    const unchanged = noteUnchanged(phase, member, queue);
    await recordEvent({ ...ctx, attempt: member.attempt }, "repair-end", { payload: {
      cause: member.endCause, stopReason: member.repairStopReason, ...(cap.asked() ? { wrapUp: cap.asked() } : {}), allowance, usage: member.usage, turns: member.turns, firstTurn,
      messages: queue.map((m) => m.id), unchanged,
    } });
    if (unchanged.length) await recordStalled(phase, member);
  } finally {
    clearTimeout(timeout);
    clearInterval(watchdog);
    cap.dispose();
    run.repairTokens = (run.repairTokens ?? 0) + spent();
    if (phase.usd) phase.usd.spent += member.usage.cost;
    member.turns += prior.turns;
    member.toolCalls += prior.toolCalls;
    for (const key of USAGE_KEYS) member.usage[key] += prior.usage[key];
    member.startedAt = prior.startedAt;
  }
}

/** Run after discovery exits and before cleanup. Forced/user stops retain unresolved debt. */
export async function drainRepairs(launch: RunLaunch): Promise<void> {
  const { run } = launch;
  let started = false;
  // The repair phase is recorded only once an attempt or a budget refusal actually happens.
  const usd = budgetRepairPool(launch);
  const begin = async (budget: RepairBudget): Promise<void> => {
    if (started) return;
    started = true;
    await recordPhase(run, "repair", "start", { budget, ...(usd ? { afterBudgetStop: true, usd: usd.pool } : {}) });
  };
  try {
    if (usd) enterBudgetRepair(launch, usd.pool);
    await runRepairRounds(launch, begin, usd);
  } finally {
    run.budgetRepair = false;
    if (started) await recordPhase(run, "repair", "end", { tokens: run.repairTokens ?? 0, ...(usd ? { usd: usd.spent } : {}) });
  }
}

/**
 * The dollars one repair round may spend after a budget stop: what the swarm has left under its
 * ceiling, split evenly among the hordes that have not reported yet. Undefined when discovery
 * did not end at the budget, when the user stopped the run afterwards, or when the canary failed.
 */
function budgetRepairPool(launch: RunLaunch): { pool: number; spent: number } | undefined {
  const { run, swarm, state } = launch;
  if (swarm.budget === undefined || !swarm.budgetHit || run.stopLabel !== stopLabelFor("budget")) return undefined;
  if (state.disposed || run.controller.signal.aborted || run.canary !== "ok") return undefined;
  const open = swarm.runs.filter((other) => !other.reported && !other.finalized).length;
  return { pool: Math.max(0, swarm.budget - swarmSpend(swarm)) / Math.max(1, open), spent: 0 };
}

/**
 * Reopen a budget-stopped run for its repair round: every member has exited, so the stop's timer
 * and its sentinel are cleared (the sentinel would refuse a repair attempt's tools).
 */
function enterBudgetRepair(launch: RunLaunch, pool: number): void {
  const { run } = launch;
  if (run.cleanStopTimer) clearTimeout(run.cleanStopTimer);
  run.cleanStopTimer = undefined;
  run.cleanStopUntil = undefined;
  clearCleanStop(run.runDir);
  run.budgetRepair = true;
  safeNotify(run, `horde ${run.id}: budget stop; one repair round runs on the ${formatUsd(pool)} held for it`, "info");
}

/** Least an attempt after a budget stop is worth starting on: four turns at the run's average cost per turn. */
function usdFloor(run: RunLaunch["run"]): number {
  const usage = totalUsage(run.members);
  return Math.max(0.005, usage.turns > 0 ? (4 * usage.cost) / usage.turns : 0);
}

/**
 * Admission in the round after a budget stop: this attempt's share of the dollars left, by its
 * demand, or undefined (recorded as a `run-budget` skip) when that is under the floor.
 */
async function fundFromHold(phase: RepairPhase, unserved: MemberState[], units: number, pendingUnits: number): Promise<number | undefined> {
  const { run } = phase.launch;
  const left = Math.max(0, phase.usd!.pool - phase.usd!.spent);
  const share = (left * units) / Math.max(1, pendingUnits);
  const floor = usdFloor(run);
  if (share >= floor) return share;
  run.budgetSkipped = [...(run.budgetSkipped ?? []), ...unserved.map((member) => `${member.name} (repair)`)];
  await recordSkipped(phase, unserved, "run-budget", { remaining: left, estimate: floor });
  return undefined;
}

function eligibleMembers(phase: RepairPhase): Array<{ member: MemberState; queue: PeerMessage[] }> {
  const { run } = phase.launch;
  return run.members.filter((member) => !stoppedByUser(run, member))
    .map((member) => ({ member, queue: queueFor(phase, member) })).filter((entry) => entry.queue.length)
    .sort((a, b) => repairPriority(a.queue[0]!) - repairPriority(b.queue[0]!) ||
      (a.member.repairs ?? 0) - (b.member.repairs ?? 0) || a.queue[0]!.createdAt.localeCompare(b.queue[0]!.createdAt));
}

/** The queue a member was handed this round, by message id, at the signature it was handed. */
type HandedQueues = Map<string, Map<string, string>>;

/**
 * True when every blocking thread left belongs to a member already served this round, and one of
 * them is new or moved since that member was handed its queue. A correction answered mid-round
 * leaves its requester to recheck it; finishing the round on administrative rechecks first spent
 * the clock that recheck needed, so when a later round exists it starts now. A blocker the member
 * left as it was handed is no reason to serve it again early; the last round serves everyone.
 */
export function blockedOnServed(eligible: Array<{ member: MemberState; queue: PeerMessage[] }>, handed: HandedQueues): boolean {
  let moved = false;
  for (const { member, queue } of eligible) {
    const seen = handed.get(member.name);
    for (const m of queue) {
      if (repairPriority(m) !== 0) continue;
      if (!seen) return false;
      if (seen.get(m.id) !== threadSignature(m)) moved = true;
    }
  }
  return moved;
}

/**
 * Schedule with every member eligible. A scheduling error is reported and the phase goes on with
 * the queues it has: one refused assignment otherwise failed the run before its deliverable.
 */
async function scheduleAfterDiscovery(launch: RunLaunch): Promise<void> {
  try {
    await scheduleCollaboration(launch, { settleMs: 0, liveOnly: false });
  } catch (error) {
    safeNotify(launch.run, `horde ${launch.run.id}: repair scheduling failed, continuing: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

async function runRepairRounds(launch: RunLaunch, begin: (budget: RepairBudget) => Promise<void>, usd?: RepairPhase["usd"]): Promise<void> {
  const { run } = launch;
  // The dollars held at a budget stop pay for one round.
  const configured = Math.max(0, Math.min(6, envNumber("PI_HORDE_REPAIR_ROUNDS", 4)));
  const rounds = Math.min(usd ? 1 : 6, configured);
  if (rounds === 0 || stopReason(launch)) return;
  // Tokens and time are sized as for a full phase: after a budget stop the dollars are the limit,
  // and a correction raised inside the single round must still find tokens to be answered with.
  const phase: RepairPhase = { launch, floors: repairFloors(), stalled: new Map(), usd };
  await scheduleAfterDiscovery(launch);
  // Close the acknowledgments a validated answer leaves behind before sizing the budget, so they
  // neither fund an attempt nor make their sender eligible for one.
  await closeConfirmedBookkeeping(phase);
  // Their queued work is neither funded nor attempted; say so once instead of opening a phase
  // sized for members that cannot run (#253).
  await recordSkipped(phase, run.members.filter((member) => stoppedByUser(run, member)), "stopped-by-user", {});
  const budget = repairBudget(eligibleMembers(phase).map((entry) => repairDemand(entry.queue)), phase.floors, usd ? configured : rounds);
  if (budget.queued === 0) return;
  const deadline = Date.now() + budget.ms;
  const exhausted = () => stopReason(launch) || Date.now() >= deadline || (run.repairTokens ?? 0) >= budget.tokens;
  for (let round = 0; round < rounds; round++) {
    if (exhausted()) return;
    if (round > 0) await scheduleAfterDiscovery(launch);
    // A worker that responded last round may have left a confirmation awaiting closure; close it
    // here rather than respawn its sender to acknowledge it.
    if (round > 0) await closeConfirmedBookkeeping(phase);
    // One attempt per member per round, picked in priority order re-read before each attempt:
    // a thread that became blocking during an attempt moves its recipient ahead of the
    // administrative queues that were ordered first at round start.
    const handed: HandedQueues = new Map();
    for (;;) {
      if (exhausted()) return;
      const eligible = eligibleMembers(phase);
      const pending = eligible.filter((entry) => !handed.has(entry.member.name));
      if (!pending.length || (round < rounds - 1 && blockedOnServed(eligible, handed))) break;
      const next = pending[0]!;
      const pendingUnits = pending.reduce((sum, entry) => sum + repairDemand(entry.queue), 0);
      const units = repairDemand(next.queue);
      const unserved = pending.map((entry) => entry.member);
      const attemptUsd = phase.usd ? await fundFromHold(phase, unserved, units, pendingUnits) : undefined;
      if (phase.usd ? attemptUsd === undefined : await refuseUnfunded(phase, unserved)) {
        await begin(budget);
        return;
      }
      // Hold back one floor for a still-queued answer re-validation, so an attempt ahead of it
      // cannot leave the critical path's last reattestation unfunded. When the re-validation is
      // itself the next attempt, nothing is reserved.
      const reserveForReval = reserveRevalidationFloors(next.queue, pending.map((entry) => entry.queue));
      const reserveTokens = reserveForReval * phase.floors.tokens;
      const reserveMs = reserveForReval * phase.floors.ms;
      const remaining = budget.tokens - (run.repairTokens ?? 0) - reserveTokens;
      const laterRounds = rounds - round - 1;
      const tokenShare = repairTarget(next.queue, repairShare(remaining, pendingUnits, laterRounds, units), remaining, phase.floors.tokens, units);
      const tokens = repairAllowance(tokenShare, remaining, phase.floors.tokens);
      if (tokens === undefined) {
        // When the shortfall is only the reserved floor, skip this lower-priority member and move
        // on; the reserved budget waits for the re-validation. Otherwise the budget is spent.
        if (reserveForReval) {
          await recordSkipped(phase, [next.member], "revalidation-reserved", { remaining, floor: phase.floors.tokens });
          handed.set(next.member.name, new Map(next.queue.map((m) => [m.id, threadSignature(m)])));
          continue;
        }
        await begin(budget);
        await recordSkipped(phase, unserved, "insufficient-budget", { remaining, floor: phase.floors.tokens });
        return;
      }
      const remainingMs = Math.max(0, deadline - Date.now() - reserveMs);
      const fundable = Math.floor(remaining / Math.max(1, phase.floors.tokens));
      const msShare = repairTarget(next.queue, repairTimeShare(remainingMs, pendingUnits, laterRounds, fundable, units), remainingMs, phase.floors.ms, units);
      const ms = repairAllowance(msShare, remainingMs, phase.floors.ms);
      if (ms === undefined || ms < 1) {
        if (reserveForReval) {
          await recordSkipped(phase, [next.member], "revalidation-reserved", { remainingMs, floorMs: phase.floors.ms });
          handed.set(next.member.name, new Map(next.queue.map((m) => [m.id, threadSignature(m)])));
          continue;
        }
        await begin(budget);
        await recordSkipped(phase, unserved, "insufficient-time", { remainingMs, floorMs: phase.floors.ms });
        return;
      }
      await begin(budget);
      handed.set(next.member.name, new Map(next.queue.map((m) => [m.id, threadSignature(m)])));
      await repairMember(phase, next.member, ms, { tokens, turns: budget.turns, ...(attemptUsd !== undefined ? { usd: attemptUsd } : {}) });
    }
  }
}
