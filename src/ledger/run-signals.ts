import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { oneLine } from "../format.js";
import { appendEntry, boardEntry, hordePaths, requireConclusion, requireText, writeFileAtomic } from "./files.js";
import { withHordeLock } from "./lock.js";

/** A cooperative stop request written by the parent and read by member tools. */
interface CleanStopRequest {
  runId: string;
  /** Member names, or empty for "all members". */
  members: string[];
  at: string;
  /** Why the stop was requested: stop-clean, budget, deadline or solved. */
  label?: string | undefined;
}

/** The label of the stop a repair attempt gets when it reaches its allowance. */
export const REPAIR_CAP_LABEL = "repair-cap";

/** The label of the stop the watcher's worker gets shortly before its final window closes. */
export const SAURON_FINAL_LABEL = "sauron-final";

function cleanStopPath(runDir: string): string {
  return path.join(runDir, ".stop-clean");
}

export function readCleanStop(runDir: string): CleanStopRequest | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(cleanStopPath(runDir), "utf-8")) as Partial<CleanStopRequest>;
    if (typeof parsed?.runId === "string" && Array.isArray(parsed?.members)) {
      const label = typeof parsed.label === "string" ? parsed.label : undefined;
      return { runId: parsed.runId, members: parsed.members, at: parsed.at ?? "", label };
    }
  } catch {
    // No request, or a torn write; treat as none.
  }
  return undefined;
}

export function writeCleanStop(runDir: string, request: CleanStopRequest): void {
  writeFileAtomic(cleanStopPath(runDir), `${JSON.stringify(request)}\n`);
}

export function clearCleanStop(runDir: string): void {
  try {
    fs.unlinkSync(cleanStopPath(runDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Per-member liveness file, touched by the horde tool on every mutating action. */
function heartbeatPath(runDir: string, member: string): string {
  return path.join(runDir, `.hb-${member}`);
}

export function writeHeartbeat(runDir: string, member: string): void {
  fs.writeFileSync(heartbeatPath(runDir, member), `${new Date().toISOString()}\n`, "utf-8");
}

/** Time of the member's last ledger write, or undefined when it never wrote one. */
export function readHeartbeat(runDir: string, member: string): number | undefined {
  try {
    return fs.statSync(heartbeatPath(runDir, member)).mtimeMs;
  } catch {
    return undefined;
  }
}

export function clearHeartbeat(runDir: string, member: string): void {
  fs.rmSync(heartbeatPath(runDir, member), { force: true });
}

/** The clean stop pending for `runId` that covers `member`, if any. */
export function cleanStopFor(hordeDir: string, runId: string, member: string): CleanStopRequest | undefined {
  const request = readCleanStop(path.join(hordeDir, "runs", runId));
  if (!request || request.runId !== runId) return undefined;
  return request.members.length === 0 || request.members.includes(member) ? request : undefined;
}

/** True when a clean stop covering `member` is pending for `runId`. */
export function cleanStopRequestedFor(hordeDir: string, runId: string, member: string): boolean {
  return cleanStopFor(hordeDir, runId, member) !== undefined;
}

/** Written by the first member that considers the run's goal answered. */
export interface SolvedSignal {
  /** Proposal revision; confirmations and contests bind to this id. */
  revision?: string;
  member: string;
  text: string;
  at: string;
  /** Revision of each finding the text cited when it was proposed, so a later amend is visible. */
  cites?: Record<string, string>;
  /**
   * Highest F# of the run when its first answer was proposed. A live finding above it that the
   * text never names was filed after the answer was written.
   */
  findingsMark?: number;
  /** On a confirmation that completed coverage: the members whose partial confirmations it joined. */
  joined?: string[];
}

function solvedPath(runDir: string): string {
  return path.join(runDir, ".solved");
}

export function answerPath(runDir: string): string {
  return path.join(runDir, "ANSWER.md");
}

/**
 * Write the run's answer as a first-class artifact that survives finalize, so the
 * full text is never reduced to a truncated board line. `status` records the
 * validation state (proposed, validated by whom, contested, or unvalidated).
 */
export function writeAnswer(
  runDir: string,
  runId: string,
  signal: SolvedSignal,
  status: string,
): void {
  const lines = [
    `# Answer - run ${runId}`,
    "",
    `Proposed by ${signal.member}${signal.at ? ` at ${signal.at}` : ""}.`,
    `Status: ${status}`,
    `Revision: ${signal.revision ?? "legacy"}`,
    "",
    signal.text.trim(),
    "",
  ];
  writeFileAtomic(answerPath(runDir), lines.join("\n"));
}

function solvedConfirmPath(runDir: string): string {
  return path.join(runDir, ".solved-confirm");
}

/** Confirmations that each covered only the cited work their member did not write, one JSON per line. */
function solvedPartialPath(runDir: string): string {
  return path.join(runDir, ".solved-partial");
}

interface PartialConfirmation {
  member: string;
  text: string;
  at: string;
  revision?: string | undefined;
  covers: string[];
}

function readPartialConfirmations(runDir: string): PartialConfirmation[] {
  let raw: string;
  try {
    raw = fs.readFileSync(solvedPartialPath(runDir), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const out: PartialConfirmation[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<PartialConfirmation>;
      if (typeof parsed.member === "string" && Array.isArray(parsed.covers)) {
        out.push({ member: parsed.member, text: parsed.text ?? "", at: parsed.at ?? "", revision: parsed.revision, covers: parsed.covers.filter((c) => typeof c === "string") });
      }
    } catch {
      // A torn final line from an interrupted append; the lines before it stand.
    }
  }
  return out;
}

/** The cited items each member's partial confirmation of `revision` covered, by member. */
export function partialCoverage(runDir: string, revision: string | undefined): Map<string, string[]> {
  const coverage = new Map<string, string[]>();
  for (const p of readPartialConfirmations(runDir)) {
    if (p.revision === revision) coverage.set(p.member, [...new Set([...(coverage.get(p.member) ?? []), ...p.covers])]);
  }
  return coverage;
}

function solvedContestPath(runDir: string): string {
  return path.join(runDir, ".solved-contest");
}

function readSignal(file: string): SolvedSignal | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<SolvedSignal>;
    if (typeof parsed?.member === "string" && typeof parsed?.text === "string") {
      const cites = parsed.cites && typeof parsed.cites === "object" ? parsed.cites : undefined;
      const mark = typeof parsed.findingsMark === "number" ? { findingsMark: parsed.findingsMark } : {};
      const joined = Array.isArray(parsed.joined) ? { joined: parsed.joined.filter((m) => typeof m === "string") } : {};
      return { member: parsed.member, text: parsed.text, at: parsed.at ?? "", revision: parsed.revision, ...(cites ? { cites } : {}), ...mark, ...joined };
    }
  } catch {
    // No signal, or a torn write; treat as none.
  }
  return undefined;
}

export function readSolved(runDir: string): SolvedSignal | undefined {
  return readSignal(solvedPath(runDir));
}

/** The two-phase solved state: the proposal plus an optional validation or refutation. */
export interface SolvedState {
  proposal?: SolvedSignal | undefined;
  confirm?: SolvedSignal | undefined;
  contest?: SolvedSignal | undefined;
}

export function readSolvedState(runDir: string): SolvedState {
  return {
    proposal: readSignal(solvedPath(runDir)),
    confirm: readSignal(solvedConfirmPath(runDir)),
    contest: readSignal(solvedContestPath(runDir)),
  };
}

/** Resolve the same revision in polling and finalization. A contest always wins. */
export function resolveSolvedState(state: SolvedState): SolvedState {
  if (!state.proposal) return {};
  const matches = (signal?: SolvedSignal): boolean => Boolean(signal && signal.revision === state.proposal?.revision);
  return {
    proposal: state.proposal,
    contest: matches(state.contest) ? state.contest : undefined,
    confirm: !matches(state.contest) && matches(state.confirm) ? state.confirm : undefined,
  };
}

/**
 * Preserve full signals before clearing transient state. `blockers` are the open ideas a contest
 * named, which answer it by closing. Call under the horde lock.
 */
export function archiveSolved(runDir: string, state: ArchivedSolved = readSolvedState(runDir), blockers: number[] = []): void {
  if (!state.proposal) return;
  const record: ArchivedSolved = blockers.length ? { ...state, blockers } : state;
  const dir = path.join(runDir, "answers");
  fs.mkdirSync(dir, { recursive: true });
  const id = state.proposal.revision ?? state.proposal.at.replace(/[^a-zA-Z0-9]/g, "");
  writeFileAtomic(path.join(dir, `${id || "legacy"}.json`), `${JSON.stringify(record, null, 2)}\n`);
}

/** Idea ids a contest names as what is still missing; the proposal reopens once the open ones close. */
export function contestBlockers(text: string): number[] {
  return [...new Set([...text.matchAll(/(?:^|[\s(,;])#(\d{1,6})\b/g)].map((m) => Number(m[1])))];
}

/** An archived proposal; a contest that named open ideas records them. */
interface ArchivedSolved extends SolvedState {
  blockers?: number[] | undefined;
}

/**
 * Every proposal this run archived, with the confirmation or contest it ended on, oldest first.
 * The files are named by revision id, so the order comes from when each was proposed and written.
 */
export function archivedSolved(runDir: string): ArchivedSolved[] {
  const dir = path.join(runDir, "answers");
  if (!fs.existsSync(dir)) return [];
  const records = fs.readdirSync(dir).filter((file) => file.endsWith(".json")).flatMap((file) => {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dir, file), "utf-8")) as ArchivedSolved;
      return state.proposal ? [{ state, at: state.proposal.at, written: fs.statSync(path.join(dir, file)).mtimeMs }] : [];
    } catch {
      // A torn archive write loses one record of a cleared proposal, not the run.
      return [];
    }
  });
  return records.sort((a, b) => a.at.localeCompare(b.at) || a.written - b.written).map((record) => record.state);
}

/**
 * The contests archived against exactly this answer text that named no open idea. Closing ideas
 * answers the others; these are answered only by a changed answer.
 */
export function unansweredContests(runDir: string, text: string): SolvedSignal[] {
  return archivedSolved(runDir).flatMap((state) =>
    state.contest && !state.blockers?.length && state.proposal?.text.trim() === text.trim() ? [state.contest] : []);
}

/** Such contests the same answer text may collect before it has to change. */
export const REPEAT_CONTEST_LIMIT = 2;

/**
 * The findings mark a new proposal inherits: the lowest mark any earlier proposal of the run
 * carried. Re-proposing the same text therefore cannot move the mark past a finding that
 * withdrew it.
 */
export function inheritedFindingsMark(runDir: string, current: number): number {
  const earlier = archivedSolved(runDir).flatMap((state) =>
    state.proposal?.findingsMark === undefined ? [] : [state.proposal.findingsMark]);
  return Math.min(current, ...earlier);
}

/** Remove a proposal and its validation files (after a contest, or at finalize). */
export function clearSolved(runDir: string): void {
  for (const file of [solvedPath(runDir), solvedConfirmPath(runDir), solvedContestPath(runDir), solvedPartialPath(runDir)]) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/**
 * Propose that the goal is answered. The first proposal wins, but work continues
 * until a different member validates it and the parent verifies any coverage
 * requirement, or another member refutes it.
 */
export async function markSolved(
  hordeDir: string,
  runId: string,
  member: string,
  text: string | undefined,
  pins: { cites?: Record<string, string>; findingsMark?: number } = {},
): Promise<{ signal: SolvedSignal; alreadySolved: boolean }> {
  // The full answer is stored untruncated; only the board line is shortened.
  const full = requireConclusion(text, "solved").trim();
  const line = oneLine(full, 300);
  const runDir = path.join(hordeDir, "runs", runId);
  return withHordeLock(hordeDir, member, () => {
    const existing = readSolved(runDir);
    if (existing) return { signal: existing, alreadySolved: true };
    const signal: SolvedSignal = { member, text: full, at: new Date().toISOString(), revision: randomUUID(), ...pins };
    writeFileAtomic(solvedPath(runDir), `${JSON.stringify(signal)}\n`);
    // Capture the answer immediately so it survives even if the run is killed
    // before finalize; the status is upgraded on validation and at finalize.
    writeAnswer(runDir, runId, signal, "proposed; awaiting validation");
    appendEntry(hordePaths(hordeDir).board, boardEntry(member, `SOLVED proposed by ${member}: ${line}`));
    return { signal, alreadySolved: false };
  });
}

/**
 * Put a withdrawn or contested proposal back before the members, under a new revision so a
 * confirmation of the old one cannot validate it. Call under the horde lock.
 */
export function reopenSolved(runDir: string, runId: string, proposal: SolvedSignal, status: string): SolvedSignal {
  const signal: SolvedSignal = { ...proposal, at: new Date().toISOString(), revision: randomUUID() };
  writeFileAtomic(solvedPath(runDir), `${JSON.stringify(signal)}\n`);
  writeAnswer(runDir, runId, signal, status);
  return signal;
}

/**
 * Carry a confirmation to a proposal whose text and citations are those the validator confirmed.
 * A new revision alone changes nothing the validator checked. Call under the horde lock.
 */
export function carryConfirmation(
  runDir: string,
  runId: string,
  proposal: SolvedSignal,
  earlier: { validator: string; revision?: string | undefined },
): void {
  const from = earlier.revision ? ` of revision ${earlier.revision.slice(0, 8)}` : "";
  const signal: SolvedSignal = {
    member: earlier.validator,
    text: `carried from the confirmation${from}: text and citations unchanged`,
    at: new Date().toISOString(),
    revision: proposal.revision,
  };
  writeFileAtomic(solvedConfirmPath(runDir), `${JSON.stringify(signal)}\n`);
  writeAnswer(runDir, runId, proposal, `validated by ${earlier.validator} (confirmation${from} carried over: text and citations unchanged)`);
}

interface SolvedAnswer {
  ok: boolean;
  reason: string;
  /** The other member that confirmed or contested it, when applicable. */
  by?: string | undefined;
  /** For a partial confirmation: the cited items no confirmer has covered yet. */
  remaining?: string[] | undefined;
  /** For a validation that completed coverage: the members whose partial confirmations it joined. */
  with?: string[] | undefined;
}

/**
 * Which cited items a confirmation vouches for: every item the answer cites (`required`) except
 * those the confirmer wrote (`covers` leaves them out). Omitted, the confirmation covers the answer.
 */
export interface ConfirmationCoverage {
  required: string[];
  covers: string[];
}

/** ANSWER.md's status for a validation, naming the partial confirmations it completed. */
export function validatedStatus(validator: string, joined: string[] = []): string {
  return joined.length
    ? `validated by ${validator} with ${joined.join(", ")}, each confirming the cited work they did not write`
    : `validated by ${validator}`;
}

/**
 * Record a confirmation that covers only part of the answer, or validate the proposal once the
 * partial confirmations of its revision together cover every cited item. Call under the horde lock.
 */
function confirmPartially(
  hordeDir: string,
  runId: string,
  proposal: SolvedSignal,
  confirmation: PartialConfirmation,
  required: string[],
): SolvedAnswer {
  const runDir = path.join(hordeDir, "runs", runId);
  const earlier = readPartialConfirmations(runDir).filter((p) => p.revision === proposal.revision && p.member !== confirmation.member);
  const covered = new Set([...earlier.flatMap((p) => p.covers), ...confirmation.covers]);
  const remaining = required.filter((target) => !covered.has(target));
  const board = hordePaths(hordeDir).board;
  if (remaining.length > 0) {
    fs.appendFileSync(solvedPartialPath(runDir), `${JSON.stringify(confirmation)}\n`);
    appendEntry(
      board,
      boardEntry(
        confirmation.member,
        `confirmed SOLVED for the cited work it did not write (${confirmation.covers.join(", ")}); ` +
          `${remaining.join(", ")} ${remaining.length === 1 ? "still needs" : "still need"} a confirmation from a member ` +
          `who did not write ${remaining.length === 1 ? "it" : "them"}: ${confirmation.text}`,
      ),
    );
    return { ok: true, reason: "partial", remaining };
  }
  const joined = [...new Set(earlier.filter((p) => p.covers.some((c) => !confirmation.covers.includes(c))).map((p) => p.member))];
  const signal: SolvedSignal = { member: confirmation.member, text: confirmation.text, at: confirmation.at, revision: proposal.revision, joined };
  writeFileAtomic(solvedConfirmPath(runDir), `${JSON.stringify(signal)}\n`);
  writeAnswer(runDir, runId, proposal, validatedStatus(confirmation.member, joined));
  appendEntry(board, boardEntry(confirmation.member, `validated SOLVED with ${joined.join(", ")}: ${confirmation.text}`));
  return { ok: true, reason: "validated", by: confirmation.member, with: joined };
}

/**
 * A different member validates the proposal; the proposer cannot validate itself. With `coverage`
 * naming cited items the confirmer wrote, the confirmation counts only for the rest, and the
 * proposal is validated once the revision's confirmations together cover every cited item.
 */
export async function confirmSolved(
  hordeDir: string,
  runId: string,
  member: string,
  note: string | undefined,
  options: { revision?: string | undefined; coverage?: ConfirmationCoverage | undefined } = {},
): Promise<SolvedAnswer> {
  const { revision, coverage } = options;
  const runDir = path.join(hordeDir, "runs", runId);
  return withHordeLock(hordeDir, member, () => {
    const state = readSolvedState(runDir);
    if (!state.proposal) return { ok: false, reason: "no SOLVED proposal is pending" };
    if (state.proposal.member === member) return { ok: false, reason: "the proposer cannot validate their own proposal" };
    if (revision && state.proposal.revision !== revision) return { ok: false, reason: "stale answer revision; inspect the current proposal" };
    if (state.contest) return { ok: false, reason: `the proposal was already contested by ${state.contest.member}` };
    if (state.confirm) {
      // The first confirmation credits the wind-down; later ones are still verification records.
      appendEntry(hordePaths(hordeDir).board, boardEntry(member, `also validated SOLVED: ${requireText(note, "confirm-solved")}`));
      return { ok: true, reason: "already validated", by: state.confirm.member };
    }
    if (coverage && coverage.covers.length < coverage.required.length) {
      const confirmation = {
        member, text: requireText(note, "confirm-solved"), at: new Date().toISOString(), revision: state.proposal.revision, covers: coverage.covers,
      };
      return confirmPartially(hordeDir, runId, state.proposal, confirmation, coverage.required);
    }
    const signal: SolvedSignal = {
      member,
      text: requireText(note, "confirm-solved"),
      at: new Date().toISOString(),
      revision: state.proposal.revision,
    };
    writeFileAtomic(solvedConfirmPath(runDir), `${JSON.stringify(signal)}\n`);
    if (state.proposal) writeAnswer(runDir, runId, state.proposal, `validated by ${member}`);
    appendEntry(hordePaths(hordeDir).board, boardEntry(member, `validated SOLVED: ${signal.text}`));
    return { ok: true, reason: "validated", by: member };
  });
}

/** A different member refutes the proposal; the parent clears it and work continues. */
export async function contestSolved(
  hordeDir: string,
  runId: string,
  member: string,
  note: string | undefined,
  revision?: string,
): Promise<SolvedAnswer> {
  const runDir = path.join(hordeDir, "runs", runId);
  return withHordeLock(hordeDir, member, () => {
    const state = readSolvedState(runDir);
    if (!state.proposal) return { ok: false, reason: "no SOLVED proposal is pending" };
    if (state.proposal.member === member) return { ok: false, reason: "the proposer cannot contest their own proposal" };
    if (revision && state.proposal.revision !== revision) return { ok: false, reason: "stale answer revision; inspect the current proposal" };
    const signal: SolvedSignal = {
      member,
      text: requireText(note, "contest-solved"),
      at: new Date().toISOString(),
      revision: state.proposal.revision,
    };
    writeFileAtomic(solvedContestPath(runDir), `${JSON.stringify(signal)}\n`);
    if (state.proposal) writeAnswer(runDir, runId, state.proposal, `contested by ${member}: ${signal.text}`);
    appendEntry(hordePaths(hordeDir).board, boardEntry(member, `contested SOLVED: ${signal.text}`));
    return { ok: true, reason: "contested", by: member };
  });
}
