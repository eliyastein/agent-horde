import type { ChildProcess } from "node:child_process";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { HordeTarget } from "../args.js";
import { errorMessage } from "../format.js";
import { postBoard } from "../ledger/board.js";
import { OPERATOR_ACTOR } from "../ledger/collaboration.js";
import type { OperatorMessage } from "../ledger/collaboration.js";
import { transactEvent } from "../ledger/events.js";
import { readCleanStop, readSolvedState, writeCleanStop } from "../ledger/run-signals.js";
import { recordLifecycle } from "./lifecycle.js";
import type { MemberState } from "../member.js";
import { hordeLabel } from "./types.js";
import type { HordeRun, Swarm } from "./types.js";
import { refreshRun, safeNotify } from "./ui.js";

/** How long stop-clean lets members wrap up before it escalates to stop-hard. */
const CLEAN_STOP_GRACE_MS = 90_000;

/** One final extension when a member is actively writing at the clean-stop deadline. */
const CLEAN_STOP_ACTIVE_GRACE_MS = Number(process.env.PI_HORDE_ACTIVE_GRACE_MS) || 15_000;

/**
 * A member whose tool call was already running when the stop was requested hears of the stop
 * only when that call returns. It is owed this long after the return to record its work, and the
 * deadline is held once, for at most the cap, to give it that.
 */
const CLEAN_STOP_WRAP_UP_MS = Number(process.env.PI_HORDE_WRAP_UP_MS) || 30_000;
const CLEAN_STOP_LATE_CAP_MS = Number(process.env.PI_HORDE_LATE_CAP_MS) || 60_000;

/** Extra window during stop for a live member to validate a solve landing at the wire. */
const SOLVED_STOP_MS = Number(process.env.PI_HORDE_SOLVED_STOP_MS) || 30_000;

/** Longest instruction `tell` accepts; it is inserted whole into every recipient's context. */
const TELL_MAX_CHARS = 4000;

/** Why a clean stop was requested; selects the report's stop label. */
type CleanStopLabel = "stop-clean" | "deadline" | "solved" | "budget";

interface CleanStopOptions {
  graceMs?: number | undefined;
  postmortem?: boolean | undefined;
  label?: CleanStopLabel | undefined;
}

/** A control target resolved to one run: every member, or the named ones. */
export type RunTarget = { kind: "all" } | { kind: "members"; names: string[] };

/** One run a control command applies to, with its share of the target. */
export interface RunSelection {
  run: HordeRun;
  target: RunTarget;
}

/**
 * Resolve a target across the swarm: `all` and `hN` select whole runs, a bare member selects
 * that member in every horde, `hN:member-M` one member of one horde. Runs the target does not
 * touch are left out. Notifies and returns undefined when a horde or member does not exist.
 */
export function resolveTargets(
  swarm: Swarm,
  target: HordeTarget,
  ctx: ExtensionCommandContext,
): RunSelection[] | undefined {
  if (target.kind === "all") return swarm.runs.map((run) => ({ run, target: { kind: "all" } }));
  const whole = new Set<HordeRun>();
  const named = new Map<HordeRun, Set<string>>();
  const invalid: string[] = [];
  for (const item of target.items) {
    const runs = item.horde === undefined ? swarm.runs : swarm.runs.filter((run) => run.horde === item.horde);
    if (runs.length === 0) {
      invalid.push(hordeLabel(item.horde ?? 0));
      continue;
    }
    for (const run of runs) {
      if (item.member === undefined) {
        whole.add(run);
        continue;
      }
      if (!run.members.some((member) => member.name === item.member)) {
        invalid.push(swarm.hordes > 1 ? `${hordeLabel(run.horde)}:${item.member}` : item.member);
        continue;
      }
      if (!named.has(run)) named.set(run, new Set());
      named.get(run)!.add(item.member);
    }
  }
  if (invalid.length > 0) {
    const hordes = invalid.filter((name) => !name.includes("member"));
    const members = invalid.filter((name) => name.includes("member"));
    if (hordes.length > 0) ctx.ui.notify(`no such horde: ${[...new Set(hordes)].join(", ")}`, "error");
    if (members.length > 0) ctx.ui.notify(`no such member: ${[...new Set(members)].join(", ")}`, "error");
    return undefined;
  }
  return swarm.runs.flatMap((run): RunSelection[] => {
    if (whole.has(run)) return [{ run, target: { kind: "all" } }];
    const names = named.get(run);
    return names ? [{ run, target: { kind: "members", names: [...names] } }] : [];
  });
}

function selectedMembers(run: HordeRun, target: RunTarget): { members: MemberState[]; invalid: string[] } {
  if (target.kind === "all") return { members: run.members, invalid: [] };
  const known = new Set(run.members.map((m) => m.name));
  return {
    members: run.members.filter((m) => target.names.includes(m.name)),
    invalid: target.names.filter((name) => !known.has(name)),
  };
}

/** Resolve a run target, or notify and return undefined when it names unknown members. */
export function targetMembers(
  run: HordeRun,
  target: RunTarget,
  ctx: ExtensionCommandContext,
): MemberState[] | undefined {
  const { members, invalid } = selectedMembers(run, target);
  if (invalid.length === 0) return members;
  ctx.ui.notify(`no such member: ${invalid.join(", ")}`, "error");
  return undefined;
}

function liveProc(run: HordeRun, name: string): ChildProcess | undefined {
  const proc = run.procs.get(name);
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return undefined;
  return proc;
}

/**
 * Record a stop of `members`. The run itself counts as stopped only when the stop leaves nobody
 * to carry on: it names every member, or the members it does not name are already down for good.
 * A stop of some members leaves the budget, resets, continuations and `tell` working for the rest.
 */
function markStopped(run: HordeRun, members: MemberState[], all: boolean, label: string, graceMs?: number): void {
  run.budgetRepair = false;
  for (const member of members) member.stoppedBy ??= label;
  const nobodyLeft = run.members.every((m) => m.stoppedBy !== undefined || run.settled?.has(m.name) === true);
  if (!all && !nobodyLeft) return;
  // A clean stop passes its grace period, and the watcher's worker wraps up inside it (#244).
  if (label !== stopLabelFor("solved")) {
    if (graceMs === undefined) run.sauron?.stop();
    else run.sauron?.stopClean(graceMs, label);
  }
  run.stopped = true;
  run.userStop = true;
  run.stopLabel = label;
}

export function hardStopMembers(run: HordeRun, names: string[]): void {
  for (const name of names) {
    const controller = run.controllers.get(name);
    if (controller && !controller.signal.aborted) controller.abort();
  }
}

/** `h2: ` in a swarm's notifications, nothing for a swarm of one. */
function prefix(run: HordeRun): string {
  return (run.hordes ?? 1) > 1 ? `${hordeLabel(run.horde)}: ` : "";
}

/**
 * `tell`: record an instruction from the user for the targeted members that are running. Each
 * recipient's process inserts it into its context at its next turn boundary, and so does every
 * later session of that member, so a reset or a compaction does not lose the steering.
 */
export async function tellMembers(run: HordeRun, target: RunTarget, ctx: ExtensionCommandContext, text: string): Promise<void> {
  const members = targetMembers(run, target, ctx);
  if (!members) return;
  if (run.stopped || run.reported || run.finalized) {
    ctx.ui.notify(`${prefix(run)}the run is stopping or finalizing; nothing was sent`, "error");
    return;
  }
  if (text.length > TELL_MAX_CHARS) {
    ctx.ui.notify(`${prefix(run)}the instruction is ${text.length} characters; the limit is ${TELL_MAX_CHARS}`, "error");
    return;
  }
  const live = members.filter((m) => m.status === "running" || m.status === "starting").map((m) => m.name);
  const down = members.filter((m) => !live.includes(m.name)).map((m) => m.name);
  if (target.kind === "members" && down.length > 0) ctx.ui.notify(`${prefix(run)}not running, not told: ${down.join(", ")}`, "warning");
  if (live.length === 0) {
    ctx.ui.notify(`${prefix(run)}no running members to tell`, "info");
    return;
  }
  try {
    const event = await transactEvent({ hordeDir: run.hordeDir, runId: run.id, actor: OPERATOR_ACTOR, attempt: OPERATOR_ACTOR }, "tell", (_events, seq) => {
      const operatorMessage: OperatorMessage = { id: `O${seq}`, to: live, text, createdAt: new Date().toISOString(), deliveries: {} };
      return { payload: { operatorMessage } };
    });
    const id = (event.payload.operatorMessage as OperatorMessage).id;
    ctx.ui.notify(`${prefix(run)}${id} sent to ${live.join(", ")}; each reads it at its next turn`, "info");
  } catch (error) {
    ctx.ui.notify(`${prefix(run)}could not record the instruction (${errorMessage(error)})`, "error");
  }
}

/**
 * `tell sauron`: hand the watcher of one horde a task from the user. Its worker runs the task as it
 * runs the watcher's own proposals, without an inspection first.
 */
export async function tellSauron(swarm: Swarm, horde: number | undefined, ctx: ExtensionCommandContext, text: string): Promise<void> {
  if (horde === undefined && swarm.runs.length > 1) {
    ctx.ui.notify(`${swarm.runs.length} hordes are running; name one: /agent-horde tell hN:sauron <task>`, "error");
    return;
  }
  const run = horde === undefined ? swarm.runs[0] : swarm.runs.find((candidate) => candidate.horde === horde);
  if (!run) {
    ctx.ui.notify(`no horde ${hordeLabel(horde ?? 0)} in this run`, "error");
    return;
  }
  if (!run.sauron) {
    ctx.ui.notify(`${prefix(run)}this run has no watcher; start a run with --sauron to use tell sauron`, "error");
    return;
  }
  if (run.stopped || run.reported || run.finalized) {
    ctx.ui.notify(`${prefix(run)}the run is stopping or finalizing; nothing was sent`, "error");
    return;
  }
  if (text.length > TELL_MAX_CHARS) {
    ctx.ui.notify(`${prefix(run)}the task is ${text.length} characters; the limit is ${TELL_MAX_CHARS}`, "error");
    return;
  }
  const refused = await run.sauron.assign(text);
  if (refused) ctx.ui.notify(`${prefix(run)}${refused}; nothing was sent`, "error");
  else ctx.ui.notify(`${prefix(run)}task handed to sauron; its worker runs it ${run.sauron.pending.length ? "after the tasks ahead of it" : "now"}`, "info");
}

export function stopHard(run: HordeRun, target: RunTarget, ctx: ExtensionCommandContext): void {
  const members = targetMembers(run, target, ctx);
  if (!members) return;
  const names = members.map((m) => m.name);
  markStopped(run, members, target.kind === "all", "stopped by user");
  hardStopMembers(run, names);
  void recordLifecycle(run, "stop-hard", { members: names, by: "user" });
  ctx.ui.notify(`${prefix(run)}stop-hard: terminating ${names.join(", ")}`, "warning");
}

/** Suspend (SIGSTOP) or resume (SIGCONT) the targeted live members. */
export function setPaused(
  run: HordeRun,
  target: RunTarget,
  ctx: ExtensionCommandContext,
  paused: boolean,
): void {
  if (process.platform === "win32") {
    ctx.ui.notify("pause/resume are not supported on Windows", "error");
    return;
  }
  const members = targetMembers(run, target, ctx);
  if (!members) return;
  if (target.kind === "all" && run.sauron) run.sauron.paused = paused;
  let changed = 0;
  const targets = target.kind === "all" && run.sauron ? [...members, run.sauron.member] : members;
  for (const member of targets) {
    const proc = liveProc(run, member.name);
    if (!proc || member.paused === paused) continue;
    proc.kill(paused ? "SIGSTOP" : "SIGCONT");
    member.paused = paused;
    changed++;
  }
  refreshRun(run);
  const message = paused
    ? changed > 0
      ? `paused ${changed} member(s)`
      : "no running members to pause"
    : changed > 0
      ? `resumed ${changed} member(s)`
      : "no paused members to resume";
  ctx.ui.notify(`${prefix(run)}${message}`, "info");
}

/** How the board notice opens: only stop-clean is a request, the others report what happened. */
function stopNoticeFor(label: CleanStopLabel): string {
  if (label === "deadline") return "deadline reached";
  if (label === "budget") return "budget reached";
  if (label === "solved") return "solved wind-down";
  return "stop-clean requested";
}

/** The run's stop label for a clean stop, also recorded as each stopped member's `stoppedBy`. */
export function stopLabelFor(label: CleanStopLabel): string {
  if (label === "deadline") return "stopped at deadline";
  if (label === "budget") return "stopped at budget";
  if (label === "solved") return "stopped during solved wind-down";
  return "stopped by user";
}

/** Write the sentinel member tools read; an empty member list means the whole run. */
function writeStopSentinel(run: HordeRun, all: boolean, requested: string[], label: CleanStopLabel): void {
  const existing = readCleanStop(run.runDir);
  const members =
    all || (existing?.runId === run.id && existing.members.length === 0)
      ? []
      : Array.from(new Set([...(existing?.members ?? []), ...requested]));
  writeCleanStop(run.runDir, { runId: run.id, members, at: new Date().toISOString(), label });
}

/** Push the clean-stop deadline out once, for a reason the operator is told about. */
function holdCleanStop(
  run: HordeRun,
  members: MemberState[],
  label: CleanStopLabel,
  holdMs: number,
  message: string,
): void {
  run.cleanStopUntil = Date.now() + holdMs;
  run.cleanStopTimer = setTimeout(() => finishCleanStop(run, members, label), holdMs);
  run.cleanStopTimer.unref?.();
  safeNotify(run, `${prefix(run)}${message}`, "info");
  refreshRun(run);
}

/**
 * How long the deadline must be held so that members who were inside a tool call when the stop
 * was requested get their wrap-up time after it returned; the names are the members it is for.
 */
export function lateWrapUpHold(members: MemberState[], now: number): { holdMs: number; names: string[] } {
  let holdMs = 0;
  const names: string[] = [];
  for (const member of members) {
    const owed = member.stopCallPending
      ? CLEAN_STOP_LATE_CAP_MS
      : member.stopCallEndedAt === undefined
        ? 0
        : CLEAN_STOP_WRAP_UP_MS - (now - member.stopCallEndedAt);
    if (owed <= 0) continue;
    names.push(member.name);
    holdMs = Math.max(holdMs, Math.min(owed, CLEAN_STOP_LATE_CAP_MS));
  }
  return { holdMs, names };
}

/**
 * The clean-stop deadline: hold once for members a running tool call kept from hearing of the
 * stop, hold once for members still writing, hold once for a
 * validator of a solve that landed during wind-down, then hard-stop the rest.
 */
function finishCleanStop(run: HordeRun, members: MemberState[], label: CleanStopLabel): void {
  const now = Date.now();
  const late = lateWrapUpHold(members.filter((member) => Boolean(liveProc(run, member.name))), now);
  if (!run.cleanStopLateHeld && late.holdMs > 0) {
    run.cleanStopLateHeld = true;
    void recordLifecycle(run, "stop-hold", { members: late.names, holdMs: late.holdMs, by: label, reason: "tool-in-flight" });
    holdCleanStop(
      run,
      members,
      label,
      late.holdMs,
      `${label}: holding ${Math.round(late.holdMs / 1000)}s for ${late.names.join(", ")}, ` +
        "whose tool call was still running when the stop was requested",
    );
    return;
  }
  const recentlyActive = members.filter(
    (member) =>
      Boolean(liveProc(run, member.name)) &&
      member.lastActivityAt !== undefined &&
      now - member.lastActivityAt <= CLEAN_STOP_ACTIVE_GRACE_MS,
  );
  if (!run.cleanStopExtended && recentlyActive.length > 0) {
    run.cleanStopExtended = true;
    holdCleanStop(
      run,
      members,
      label,
      CLEAN_STOP_ACTIVE_GRACE_MS,
      `${label}: extending ${Math.round(CLEAN_STOP_ACTIVE_GRACE_MS / 1000)}s for active writers ` +
        recentlyActive.map((member) => member.name).join(", "),
    );
    return;
  }
  const solvedState = readSolvedState(run.runDir);
  const proposer = solvedState.proposal?.member;
  const validatorAlive =
    proposer !== undefined &&
    !solvedState.confirm &&
    !solvedState.contest &&
    members.some((member) => member.name !== proposer && Boolean(liveProc(run, member.name)));
  if (!run.solvedStopExtended && validatorAlive) {
    run.solvedStopExtended = true;
    holdCleanStop(
      run,
      members,
      label,
      SOLVED_STOP_MS,
      `${label}: holding ${Math.round(SOLVED_STOP_MS / 1000)}s for a validator of ${proposer}'s SOLVED`,
    );
    return;
  }
  run.cleanStopTimer = undefined;
  run.cleanStopUntil = undefined;
  hardStopMembers(run, run.cleanStopNames);
  void recordLifecycle(run, "stop-hard", { members: run.cleanStopNames, by: label });
  safeNotify(run, `${prefix(run)}${label} deadline reached: terminating ${run.cleanStopNames.join(", ")}`, "warning");
  refreshRun(run);
}

/**
 * Called when a member's process has exited. Once every member a clean stop named is down the
 * stop is over: its deadline is cancelled, so no `stop-hard` is recorded for members that ended
 * on their own and the run is no longer shown as stopping.
 */
export function settleCleanStop(run: HordeRun): void {
  if (!run.cleanStopTimer) return;
  if (run.cleanStopNames.some((name) => liveProc(run, name) !== undefined)) return;
  clearTimeout(run.cleanStopTimer);
  run.cleanStopTimer = undefined;
  run.cleanStopUntil = undefined;
  refreshRun(run);
}

/** A suspended member cannot wrap up; wake the ones being cleaned up. */
function wakePaused(run: HordeRun, members: MemberState[]): void {
  if (process.platform === "win32") return;
  for (const member of members) {
    if (member.paused) {
      liveProc(run, member.name)?.kill("SIGCONT");
      member.paused = false;
    }
  }
}

/** Ask the targeted members to wrap up, with a hard stop once the grace period ends. */
export async function requestCleanStop(
  run: HordeRun,
  target: RunTarget,
  ctx: ExtensionCommandContext,
  options: CleanStopOptions = {},
): Promise<void> {
  const label = options.label ?? "stop-clean";
  const members = targetMembers(run, target, ctx);
  if (!members) return;
  if (members.length === 0) {
    ctx.ui.notify(`${prefix(run)}no running members to stop`, "info");
    return;
  }
  const grace = options.graceMs ?? CLEAN_STOP_GRACE_MS;
  const all = target.kind === "all";
  const requested = members.map((m) => m.name);
  // A solved wind-down still has a final watcher pass before synthesis.
  writeStopSentinel(run, all && !(run.sauron && label === "solved"), requested, label);
  await recordLifecycle(run, "stop-clean", { label, members: requested, all, graceMs: grace });

  markStopped(run, members, all, stopLabelFor(label), grace);
  if (options.postmortem === true) run.postmortemFlag = true;
  run.cleanStopNames = all
    ? run.members.map((m) => m.name)
    : Array.from(new Set([...run.cleanStopNames, ...requested]));
  run.cleanStopUntil = Date.now() + grace;
  run.cleanStopExtended = false;
  run.cleanStopLateHeld = false;
  for (const member of members) {
    member.stopCallEndedAt = undefined;
    member.stopCallPending = member.currentTool !== undefined && member.currentTool !== "horde" ? true : undefined;
  }
  if (run.cleanStopTimer) clearTimeout(run.cleanStopTimer);
  run.cleanStopTimer = setTimeout(() => finishCleanStop(run, members, label), grace);
  run.cleanStopTimer.unref?.();

  // The answer can be validated just after the last member exits. No exit is left to settle the
  // stop then, and its deadline would hard-stop members that are already down (#244).
  settleCleanStop(run);
  if (!run.cleanStopTimer) {
    ctx.ui.notify(`${prefix(run)}${label}: every member has already exited`, "info");
    return;
  }

  wakePaused(run, members);
  refreshRun(run);
  const graceSeconds = Math.round(grace / 1000);
  ctx.ui.notify(
    `${prefix(run)}${label}: ${requested.length} member(s) wrapping up, hard stop in ${graceSeconds}s`,
    "warning",
  );
  try {
    await postBoard(
      run.hordeDir,
      "parent",
      `${stopNoticeFor(label)}: ${requested.join(", ")} wrap up; hard stop in ${graceSeconds}s. ` +
        "Tools other than horde are refused from now on: record unwritten findings and facts, then finish or drop your claimed ideas.",
    );
  } catch {
    // The board notice is best effort.
  }
}
