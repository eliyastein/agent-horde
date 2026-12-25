import { collaborationState, openMessages } from "../ledger/collaboration.js";
import type { PeerMessage } from "../ledger/collaboration.js";
import { recordEvent } from "../ledger/events.js";
import { answerCitationOwners } from "../ledger/findings.js";
import { partialCoverage, readSolvedState } from "../ledger/run-signals.js";
import type { SolvedSignal } from "../ledger/run-signals.js";
import type { MemberState } from "../member.js";
import { runCollaborationAction } from "../tool/collaboration-actions.js";
import type { RunLaunch } from "./supervise.js";
import type { HordeRun } from "./types.js";

/** What a pending, unvalidated answer still needs: the cited items no confirmation has covered. */
export interface AnswerValidationGap {
  proposal: SolvedSignal;
  /** Who wrote each cited item. */
  owners: Map<string, string>;
  /** Members who already confirmed this revision for part of it. */
  confirmed: Set<string>;
  remaining: string[];
}

/**
 * The member to ask to validate the answer: not its proposer, not a member that already confirmed
 * this revision, and one whose confirmation covers at least one uncovered item (any member, when
 * the answer cites nothing). The member covering the most uncovered items goes first, then the
 * fewest open review requests, then roster order.
 */
export function pickAnswerValidator(members: MemberState[], gap: AnswerValidationGap, load: Map<string, number>): MemberState | undefined {
  const covers = (m: MemberState): number => gap.remaining.filter((target) => gap.owners.get(target) !== m.name).length;
  return members
    .filter((m) => m.name !== gap.proposal.member && !gap.confirmed.has(m.name))
    .filter((m) => gap.owners.size === 0 || covers(m) > 0)
    .sort((a, b) => covers(b) - covers(a) || (load.get(a.name) ?? 0) - (load.get(b.name) ?? 0))[0];
}

function validationGap(run: HordeRun): AnswerValidationGap | undefined {
  const state = readSolvedState(run.runDir);
  const proposal = state.proposal;
  if (!proposal) return undefined;
  const settled = (signal?: SolvedSignal): boolean => signal !== undefined && signal.revision === proposal.revision;
  if (settled(state.confirm) || settled(state.contest)) return undefined;
  const owners = answerCitationOwners(run.hordeDir, run.id, proposal.text);
  const coverage = partialCoverage(run.runDir, proposal.revision);
  const covered = new Set([...coverage.values()].flat());
  return { proposal, owners, confirmed: new Set(coverage.keys()), remaining: [...owners.keys()].filter((target) => !covered.has(target)) };
}

/**
 * The member the repair phase would ask to validate the pending answer, if the answer is
 * unvalidated and some member other than its proposer can cover what is left of it.
 */
export function repairValidatorFor(run: HordeRun): MemberState | undefined {
  const gap = validationGap(run);
  return gap ? pickAnswerValidator(run.members, gap, new Map()) : undefined;
}

function isValidationRequest(m: PeerMessage): boolean {
  return m.sender === "parent" && m.target === "answer" && m.kind === "review-request";
}

/**
 * Close the parent's validation requests that are served or moot: the answer is settled or
 * re-proposed, or the recipient already confirmed this revision. A confirmation is recorded by
 * confirm-solved, not by answering the thread, so the scheduler closes it rather than respawning
 * the member to acknowledge it.
 */
async function closeServedRequests(launch: RunLaunch, gap: AnswerValidationGap | undefined): Promise<PeerMessage[]> {
  const { run } = launch;
  const ctx = { hordeDir: run.hordeDir, runId: run.id, actor: "parent", attempt: "scheduler" };
  const open = openMessages(collaborationState(run.hordeDir, run.id)).filter(isValidationRequest);
  const served = open.filter((m) => !gap || m.revision !== gap.proposal.revision || gap.confirmed.has(m.to));
  for (const m of served) {
    await recordEvent(ctx, "repair-closed", {
      payload: {
        transition: { id: m.id, state: "resolved", text: "Closed by the scheduler: the recipient confirmed this answer revision, or the answer moved on." },
        reason: "answer-validation-served",
      },
      parents: [m.id],
    });
  }
  return open.filter((m) => !served.includes(m));
}

/**
 * After discovery, ask one member at a time to validate a pending answer no confirmation has
 * validated. Validation otherwise depends on members still running when the answer is proposed:
 * a member that finished first, and is the only one who did not write some cited item, was never
 * asked, and the answer committed unvalidated (#189).
 */
export async function assignAnswerValidation(launch: RunLaunch): Promise<void> {
  const { run } = launch;
  const gap = validationGap(run);
  const stillOpen = await closeServedRequests(launch, gap);
  if (!gap || stillOpen.length > 0) return;
  const state = collaborationState(run.hordeDir, run.id);
  const load = new Map<string, number>();
  for (const m of openMessages(state)) if (m.kind === "review-request") load.set(m.to, (load.get(m.to) ?? 0) + 1);
  const validator = pickAnswerValidator(run.members, gap, load);
  if (!validator) return;
  const revision = gap.proposal.revision ?? "";
  const mine = gap.remaining.filter((target) => gap.owners.get(target) !== validator.name);
  const counts = gap.owners.size === 0
    ? "The answer cites no finding or artifact, so your confirmation validates it."
    : `Your confirmation counts for the cited work you did not write; still uncovered by any confirmation: ${gap.remaining.join(", ")}, of which you can cover ${mine.join(", ")}.`;
  await runCollaborationAction({ hordeDir: run.hordeDir, runId: run.id, actor: "parent", attempt: "scheduler" }, {
    action: "message", kind: "review-request", target: "answer", to: validator.name,
    text:
      `The answer ${gap.proposal.member} proposed (revision ${revision}) is not validated yet. Read it with 'horde inspect' target=answer and check it against the ledger. ` +
      `If it holds, call 'horde confirm-solved' with revision=${revision}; if it does not, call 'horde contest-solved' naming what is missing. ${counts}`,
    requestId: `validate:answer:${revision}:${validator.name}`,
  });
}
