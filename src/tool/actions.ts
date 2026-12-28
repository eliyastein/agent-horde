import { postBoard } from "../ledger/board.js";
import { assertClaim, confirmClaim, contestClaim, listClaims, retractClaim, supersedeClaim } from "../ledger/claims.js";
import type { ClaimEntry } from "../ledger/claims.js";
import { listConcerns } from "../ledger/concerns.js";
import { addFact, factUnsettled, listFacts, retractedFactCitations, retractFact, supersededFactCitations, unsettledFactCitations } from "../ledger/facts.js";
import type { FactEntry } from "../ledger/facts.js";
import * as path from "node:path";
import { CLUSTER_THRESHOLD } from "../ledger/clusters.js";
import { collaborationState, openMessages } from "../ledger/collaboration.js";
import {
  addFinding, amendFinding, answerArtifactsLackingReview, answerCitationOwners, answerCitations, answerStaleFor,
  findingReviewState, findingRevision, findingsAwaitingReview, findingsHighWater, findingSummaries, listFindingsForRun,
  verifyFinding,
} from "../ledger/findings.js";
import { textOverlap } from "../ledger/text-match.js";
import { addIdea, claimIdea, dropIdea, finishIdea, listIdeas, ruleOutIdea, ruleOutUnchecked } from "../ledger/ideas.js";
import { duplicateCloseNote, inheritedScopeNote, requireDuplicateTarget } from "./duplicate-close.js";
import type { Idea } from "../ledger/ideas.js";
import { claimResource, listResources } from "../ledger/resources.js";
import {
  cleanStopRequestedFor, confirmSolved, contestBlockers, contestSolved, inheritedFindingsMark, markSolved, readSolved,
  REPEAT_CONTEST_LIMIT, unansweredContests, type ConfirmationCoverage,
} from "../ledger/run-signals.js";
import { oneLine } from "../format.js";
import type { SiblingHorde } from "../member.js";
import { undefinedResourceCitations, validateFindingResourceCitations } from "../citations.js";
import { idleHint } from "./hints.js";
import type { HordeToolParams } from "./params.js";
import { COLLABORATION_ACTIONS, runCollaborationAction } from "./collaboration-actions.js";
import { readEvents, recordEvent } from "../ledger/events.js";
import type { EventContext } from "../ledger/events.js";

const CLEAN_STOP_NOTICE =
  "A clean stop is in effect for this run. Stop starting new work. File the findings and facts " +
  "you have not recorded yet, mark your claimed ideas done or drop them, then write your final " +
  "summary and make no further tool calls.";

/** Actions that start new work, refused while a clean stop is pending for the member. */
const NEW_WORK_ACTIONS = new Set<HordeToolParams["action"]>(["idea", "claim", "assert", "resource"]);

const WORK_PLAN_POST =
  /^\s*(?:plan\s*:|i (?:will|plan to)\b|i'll\b|starting (?:with|on)\b|focus\s*:)/i;

interface ActionResult {
  text: string;
  id?: number;
  /** True when the call changed nothing, such as a duplicate idea. */
  noop?: boolean;
  /** True when a finding or fact matched an existing record instead of creating one. */
  duplicate?: boolean;
  /** For confirm-solved: whether this confirmation validated the proposal or joined an earlier one. */
  confirmation?: "credited" | "additional" | "partial";
  /** For amend: the revisions the edit moved between, and whether the claim line changed; reattest reads them. */
  previousRevision?: string;
  revision?: string;
  titleChanged?: boolean;
}

interface ActionContext {
  hordeDir: string;
  member: string;
  params: HordeToolParams;
  runId: string | undefined;
  /** True when a clean stop is pending for this member. */
  cleanStop: boolean;
  /** The member's role instruction, when one was assigned. */
  role: string | undefined;
  /** Other hordes of the swarm whose ledgers the read actions include, tagged by label. */
  siblings: SiblingHorde[];
}

/**
 * Shared read, local write: the read actions append each sibling horde's entries, tagged `[hN]`,
 * so a fact, a rule-out or a resource another horde recorded is not re-derived here. A sibling
 * whose ledger cannot be read is reported, not fatal.
 */
function siblingSections(siblings: SiblingHorde[], what: string, lines: (hordeDir: string) => string[]): string {
  return siblings
    .map((sibling) => {
      const tag = `[${sibling.label}]`;
      let entries: string[];
      try {
        entries = lines(sibling.hordeDir).map((line) => `${tag} ${line}`);
      } catch (error) {
        entries = [`${tag} unreadable: ${oneLine(error instanceof Error ? error.message : String(error), 120)}`];
      }
      const head = `${tag} ${what} of horde ${sibling.label} (read-only; ${sibling.hordeDir}):`;
      return `\n\n${head}\n${entries.length > 0 ? entries.join("\n") : `${tag} none`}`;
    })
    .join("");
}

export function isVerifierRole(role: string | undefined): boolean {
  return /verifier/i.test(role ?? "");
}

type ActionHandler = (ctx: ActionContext) => ActionResult | Promise<ActionResult>;

function requireId(params: HordeToolParams): number {
  if (typeof params.id !== "number") {
    throw new Error(`horde: id is required for action '${params.action}'`);
  }
  return params.id;
}

/** The result line of a closed idea: `text`, or `note` when a member reached for that field instead. */
function closeNote(params: HordeToolParams): string | undefined {
  return params.text ?? params.note;
}

/** The member whose `idea` write created #id in this run, from the event log; undefined outside a run. */
function ideaAuthor(hordeDir: string, runId: string | undefined, id: number): string | undefined {
  if (!runId) return undefined;
  const created = readEvents(hordeDir, runId).find(
    (event) => event.action === "idea" && event.outcome === "applied" && (event.payload.result as { id?: unknown } | undefined)?.id === id,
  );
  return created?.actor;
}

/**
 * Why each idea was dropped earlier in this run, oldest first, from the event log. A drop returns
 * the idea to the pool with no note on its line, and its reason went only to the board, so three
 * members in turn claimed one idea and diagnosed the same missing capability (#163).
 */
function earlierDrops(hordeDir: string, runId: string | undefined): Map<number, string[]> {
  const drops = new Map<number, string[]>();
  if (!runId) return drops;
  for (const event of readEvents(hordeDir, runId)) {
    if (event.action !== "drop" || event.outcome !== "applied") continue;
    const input = event.payload.input as { id?: unknown; text?: unknown; note?: unknown } | undefined;
    if (typeof input?.id !== "number") continue;
    const reason = oneLine(String(input.text ?? input.note ?? ""), 200) || "no reason given";
    drops.set(input.id, [...(drops.get(input.id) ?? []), `${event.actor}: ${reason}`]);
  }
  return drops;
}

/** The claim receipt's account of earlier drops of the idea, so the claimant starts from them. */
function droppedBeforeNote(ctx: ActionContext, id: number): string {
  const reasons = earlierDrops(ctx.hordeDir, ctx.runId).get(id);
  if (!reasons) return "";
  return (
    `\nNote: #${id} was dropped ${reasons.length === 1 ? "once" : `${reasons.length} times`} in this run (${reasons.join("; ")}). ` +
    "Start from that: if the same obstacle still holds, do not diagnose it again. Record it once with 'horde fact', unless a fact " +
    "already states it, so the next member reads it there, and take other work."
  );
}

function requireRun(ctx: ActionContext): string {
  if (!ctx.runId) throw new Error(`horde: ${ctx.params.action} needs an active run`);
  return ctx.runId;
}

function normalizeConcern(value: string | undefined): string {
  const concern = oneLine(value ?? "", 80)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (concern.length < 3) {
    throw new Error(
      "horde: finding concern is required and must be a short stable slug for the subject or " +
        "issue, such as auth-token-refresh or chapter-3-voice",
    );
  }
  return concern;
}

/** Text for a finished idea, plus the idle nudge unless the member is winding down. */
function closedIdea(ctx: ActionContext, idea: Idea, text: string): ActionResult {
  const hint = ctx.cleanStop ? "" : idleHint(ctx.hordeDir, ctx.member);
  return { text: `${text}${hint}`, id: idea.id };
}

function ideaLine(idea: Idea): string {
  const owner = idea.owner ? ` @${idea.owner}` : "";
  const note = idea.note ? `: ${idea.note}` : "";
  return `#${idea.id} [${idea.mark}]${owner} ${idea.text}${note}`;
}

function listAction({ hordeDir, siblings, runId }: ActionContext): ActionResult {
  const ideas = listIdeas(hordeDir);
  const drops = earlierDrops(hordeDir, runId);
  // An open idea shows why it was last dropped, so the reason is read before the idea is claimed.
  const withDrop = (idea: Idea): string => {
    const last = idea.mark === " " ? drops.get(idea.id)?.at(-1) : undefined;
    return last ? `${ideaLine(idea)} (dropped by ${last})` : ideaLine(idea);
  };
  const own = ideas.length === 0 ? "IDEAS.md has no ideas yet" : ideas.map(withDrop).join("\n");
  // Only closed ideas cross hordes: results prevent re-derivation, open ones would invite claims.
  const shared = siblingSections(siblings, "done and ruled-out ideas", (dir) =>
    listIdeas(dir).filter((idea) => idea.mark === "x" || idea.mark === "!").map(ideaLine));
  return { text: `${own}${shared}` };
}

async function postAction({ hordeDir, member, params }: ActionContext): Promise<ActionResult> {
  const text = params.text ?? "";
  const ownsWork = listIdeas(hordeDir).some((idea) => idea.mark === "~" && idea.owner === member);
  if (!ownsWork && WORK_PLAN_POST.test(text)) {
    return {
      text: "Claim a non-overlapping idea before posting a work plan. Ownership belongs in IDEAS.md.",
    };
  }
  await postBoard(hordeDir, member, text);
  return { text: "Posted to BOARD.md" };
}

/** A finding is filed under a claimed idea, unless it attaches evidence to another finding. */
function checkFindingIdea({ hordeDir, member, params }: ActionContext): void {
  if (params.idea === undefined) {
    // Name the parameter and the caller's claims: a member that held its claim read the old
    // "claim the work before reporting it" as a claim problem and never added idea= (#253).
    const held = listIdeas(hordeDir).filter((entry) => entry.mark === "~" && entry.owner === member).map((entry) => entry.id);
    const hint = held.length === 1
      ? `You hold #${held[0]}: repeat the call with idea=${held[0]}`
      : held.length > 1
        ? `You hold ${held.map((id) => `#${id}`).join(", ")}: repeat the call with idea=<the one this result belongs to>`
        : "You hold no idea: claim one, or add and claim one, then repeat the call with idea=<its id>";
    throw new Error(`horde: finding is missing the idea parameter, the id of the idea this result belongs to. ${hint}`);
  }
  const idea = listIdeas(hordeDir).find((entry) => entry.id === params.idea);
  if (!idea) throw new Error(`horde: idea #${params.idea} does not exist`);
  // Independent evidence (deltaOf) and corrections (supersedes) are filed under
  // the reporter's idea, so the verifier does not need to own it.
  const attaches = params.deltaOf !== undefined || params.supersedes !== undefined;
  if (!attaches && idea.owner !== member) {
    throw new Error(
      `horde: idea #${params.idea} is ${idea.owner ? `owned by ${idea.owner}` : "unclaimed"}; ` +
        "claim it before filing, or use deltaOf/supersedes to attach to another member's " +
        "finding",
    );
  }
  if (!params.support) {
    throw new Error(
      "horde: finding support is required; choose how strongly it is supported (reproduced/" +
        "tested/derived/sourced/speculative)",
    );
  }
}

async function findingAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params, runId } = ctx;
  checkFindingIdea(ctx);
  const text = params.text ?? "";
  validateFindingResourceCitations(hordeDir, runId, text);
  const concern = normalizeConcern(params.concern);
  const { finding, duplicateOf, corroborationFull, concernAdvisory, overlapAdvisory, deltaAdvisory } = await addFinding(
    hordeDir,
    runId ?? "",
    member,
    text,
    {
      ideaId: params.idea,
      importance: params.importance,
      confidence: params.confidence,
      support: params.support,
      concern,
      concernDef: params.concernDef,
      concernNew: params.concernNew,
      deltaOf: params.deltaOf,
      supersedes: params.supersedes,
    },
  );
  if (duplicateOf) {
    return {
      text: corroborationFull
        ? `F${finding.id} already has an independent validator. Pick an open idea unless you have distinct evidence.`
        : `F${finding.id} already records this: "${finding.title}". ` +
          `Add only a delta with distinct evidence; otherwise pick an open idea`,
      id: finding.id,
      duplicate: true,
    };
  }
  const advisory = [concernAdvisory, overlapAdvisory, deltaAdvisory, executionSupportNote(params.support, text)]
    .filter(Boolean)
    .map((note) => `\nNote: ${note}`)
    .join("");
  return { text: `Recorded finding F${finding.id} [${concern}]: ${finding.title}${advisory}${unregisteredHarness(ctx, text)}${undefinedResourceNote(ctx, text)}`, id: finding.id };
}

/** Wording that says the evidence was read or analyzed, not executed, in this run. */
const NOT_EXECUTED =
  /\b(?:offline|static(?:ally)? analy[sz]\w+|source reading|code reading|by inspection|not (?:re-?)?(?:run|executed|reproduced)|(?:retained|archived|saved|earlier|previous(?:ly)?[ -]captured) (?:captures?|logs?|traces?|data|output))\b/i;

/**
 * `tested` and `reproduced` say the author executed the claim in this run. A finding filed with
 * either whose own text describes offline analysis keeps its label, and the receipt says what the
 * label means, since the answer and the report repeat it as "tested" (#208).
 */
export function executionSupportNote(support: string | undefined, text: string): string | undefined {
  if (support !== "tested" && support !== "reproduced") return undefined;
  const match = NOT_EXECUTED.exec(text);
  if (!match) return undefined;
  return (
    `support=${support} says you executed this claim in this run, and the text says "${match[0]}". ` +
    `If the result comes from analysis of existing data or source, amend it with support=derived or sourced; ` +
    `if only part was executed, say which part in the text`
  );
}

/**
 * A finding that cites an R# this horde cannot resolve is still recorded, since the citation may be
 * a forward reference, but the receipt names the id while the member can still fix it (#193).
 */
function undefinedResourceNote(ctx: ActionContext, text: string): string {
  const missing = undefinedResourceCitations(ctx.hordeDir, text);
  if (!missing.length) return "";
  const ids = missing.map((id) => `R${id}`).join(", ");
  const sibling = ctx.siblings.length ? " A sibling horde's resource is cited by its path, not its R#." : "";
  return `\nNote: ${ids} ${missing.length === 1 ? "is" : "are"} not a registered resource. Check the id with 'horde resources', or claim the resource with 'horde resource' and amend this finding to cite it.${sibling}`;
}

const HARNESS_PATH = /\bartifacts\/[\w./-]+\.(?:py|js|mjs|cjs|ts|sh|go|rs|rb|pl)\b/g;

/**
 * A driver or harness every member rewrote because nobody registered it: a runnable under
 * artifacts/ that no resource note and no published artifact names is pointed at `resource`.
 */
function unregisteredHarness(ctx: ActionContext, text: string): string {
  const paths = [...new Set(text.match(HARNESS_PATH) ?? [])];
  if (!paths.length) return "";
  const known = listResources(ctx.hordeDir).map((resource) => `${resource.name} ${resource.note ?? ""}`).join("\n");
  const published = ctx.runId ? collaborationState(ctx.hordeDir, ctx.runId).artifacts.map((artifact) => artifact.path) : [];
  const unregistered = paths.filter((file) => !known.includes(file) && !published.some((artifact) => file.endsWith(artifact)));
  if (!unregistered.length) return "";
  return `\nNote: ${unregistered.join(", ")} looks like a harness no R# covers. Claim it with 'horde resource' (name in text, path in note) so other members reuse it instead of writing their own.`;
}

function concernsAction({ hordeDir }: ActionContext): ActionResult {
  const concerns = listConcerns(hordeDir);
  if (concerns.length === 0) return { text: "CONCERNS.md has no concerns yet" };
  return {
    text: concerns
      .map((entry) => {
        const author = entry.author ? ` @${entry.author}` : "";
        return `${entry.slug}: ${entry.definition}${author}`;
      })
      .join("\n"),
  };
}

async function verifyAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params } = ctx;
  const { finding, alreadyBy } = await verifyFinding(hordeDir, requireRun(ctx), member, {
    id: requireId(params),
    support: params.support,
    text: params.text,
  });
  if (alreadyBy) {
    return { text: `F${finding.id} was already verified by ${alreadyBy}`, id: finding.id };
  }
  return {
    text: `Verified F${finding.id} [${finding.verifiedSupport}] by ${member}: ` + finding.title,
    id: finding.id,
  };
}

async function amendAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params, runId } = ctx;
  validateFindingResourceCitations(hordeDir, runId, params.text ?? "");
  const { finding, previous, titleChanged, ranking } = await amendFinding(hordeDir, requireRun(ctx), member, {
    id: requireId(params),
    text: params.text,
    note: params.note,
    importance: params.importance,
    confidence: params.confidence,
    support: params.support,
  });
  return {
    text:
      `Amended F${finding.id}: ${finding.title}. Revision ${previous.slice(0, 12)} is superseded by the new text; ` +
      (ranking.length ? `ranking changed: ${ranking.join("; ")}. ` : "") +
      "reviews stay pinned to the revision they checked. " +
      (titleChanged ? "The claim line changed, so reviewers must review again." : "Ask reviewers to reattest if what they checked is unchanged, or to review again.") +
      undefinedResourceNote(ctx, params.text ?? ""),
    id: finding.id,
    previousRevision: previous,
    revision: findingRevision(finding),
    titleChanged,
  };
}

async function factAction({ hordeDir, member, params }: ActionContext): Promise<ActionResult> {
  if (params.retracts !== undefined) {
    const retracted = await retractFact(hordeDir, member, params.retracts);
    return {
      text: `Retracted fact T${retracted.id}: ${retracted.text}. It is no longer current ground; file a fresh fact if a corrected value is warranted.`,
      id: retracted.id,
    };
  }
  const { fact, duplicateOf, corroborationFull } = await addFact(
    hordeDir,
    member,
    params.text,
    params.deltaOf,
    params.supersedes,
  );
  if (fact.supersedes !== undefined) {
    return { text: `Recorded fact T${fact.id}, superseding T${fact.supersedes}: ${fact.text}. T${fact.supersedes} is no longer current ground.`, id: fact.id };
  }
  if (duplicateOf) {
    return {
      text: corroborationFull
        ? `Fact T${fact.id} already has an independent corroborator: ${fact.text}`
        : `Fact T${fact.id} already recorded: ${fact.text}. ` +
          `Add only a delta with 'delta-of: T${fact.id}' if you have a distinct extension.`,
      id: fact.id,
      duplicate: true,
    };
  }
  const provisional = fact.provisionalOn
    ? `\nT${fact.id} is provisional: ${fact.provisionalOn} is still auditing its subject. The answer may not quote it as settled until ${fact.provisionalOn} is closed or resolved; cite that closure with it.`
    : "";
  return { text: `Recorded fact T${fact.id}: ${fact.text}${provisional}`, id: fact.id };
}

function factLines(hordeDir: string): string[] {
  const status = (fact: FactEntry): string => {
    if (fact.retractedBy !== undefined) return ` [retracted by ${fact.retractedBy}; not current ground]`;
    if (fact.supersededBy !== undefined) return ` [superseded by T${fact.supersededBy}; not current ground]`;
    if (!fact.provisionalOn) return "";
    return factUnsettled(hordeDir, fact) ? ` [provisional: ${fact.provisionalOn} open]` : ` [was provisional on ${fact.provisionalOn}, now closed]`;
  };
  return listFacts(hordeDir).map((fact) => `T${fact.id} ${fact.text} @${fact.author}${status(fact)}`);
}

function factsAction({ hordeDir, siblings }: ActionContext): ActionResult {
  const own = factLines(hordeDir);
  const shared = siblingSections(siblings, "facts", factLines);
  return { text: `${own.length === 0 ? "FACTS.md has no facts yet" : own.join("\n")}${shared}` };
}

/** An answer that quotes a provisional fact as settled asserts what an open idea is still auditing. */
function unsettledAnswerFacts(ctx: ActionContext, text: string): string | undefined {
  const retracted = retractedFactCitations(ctx.hordeDir, text);
  if (retracted.length) return `quotes retracted ${retracted.join(", ")}`;
  const superseded = supersededFactCitations(ctx.hordeDir, text);
  if (superseded.length) return `quotes superseded ${superseded.join(", ")}`;
  const unsettled = unsettledFactCitations(ctx.hordeDir, text);
  return unsettled.length ? `quotes provisional ${unsettled.join(", ")}` : undefined;
}

async function assertAction({ hordeDir, member, params }: ActionContext): Promise<ActionResult> {
  const claim = await assertClaim(hordeDir, member, params.text);
  return { text: `Asserted C${claim.id}: ${claim.statement}`, id: claim.id };
}

type ClaimTransition = (
  hordeDir: string,
  member: string,
  id: number,
  note: string | undefined,
) => Promise<ClaimEntry>;

/** Handler for an action that moves claim C#id to a new state. */
function claimStateAction(transition: ClaimTransition, verb: string): ActionHandler {
  return async ({ hordeDir, member, params }) => {
    const claim = await transition(hordeDir, member, requireId(params), params.text);
    return { text: `${verb} C${claim.id} [${claim.state}]`, id: claim.id };
  };
}

function claimsAction({ hordeDir }: ActionContext): ActionResult {
  const claims = listClaims(hordeDir);
  if (claims.length === 0) return { text: "CLAIMS.md has no claims yet" };
  return {
    text: claims
      .map(
        (claim) =>
          `C${claim.id} [${claim.state}]${claim.owner ? ` @${claim.owner}` : ""} ` +
          claim.statement +
          (claim.notes.length > 0 ? ` - ${claim.notes.join(" | ")}` : ""),
      )
      .join("\n"),
  };
}

async function ideaAction({ hordeDir, member, params }: ActionContext): Promise<ActionResult> {
  const { idea, duplicateOf } = await addIdea(hordeDir, member, params.text);
  if (duplicateOf) {
    const note = duplicateOf.note ? `: ${duplicateOf.note}` : "";
    const state =
      duplicateOf.mark === "x"
        ? `already done in #${duplicateOf.id}${note}`
        : duplicateOf.mark === "!"
          ? `already ruled out in #${duplicateOf.id}${note}`
          : `already exists as #${duplicateOf.id}`;
    return {
      text: `Idea ${state}. Build on it instead of adding a duplicate`,
      id: duplicateOf.id,
      noop: true,
    };
  }
  return { text: `Added idea #${idea.id}: ${idea.text}`, id: idea.id };
}

/**
 * The verifier reviews before it investigates: a verifier that claimed ideas and filed the
 * run's main findings left its first session with zero scoped reviews while its summary
 * reported verification complete. Any verdict counts; a finding it cannot reproduce gets a
 * refuting or inconclusive review, not silence. Artifact reviews assigned to it count the same
 * way: an assigned document review left open is what kept a run's only deliverable unaccepted.
 */
function checkVerifierClaim(ctx: ActionContext): void {
  if (!ctx.runId || !isVerifierRole(ctx.role)) return;
  const findings = findingsAwaitingReview(ctx.hordeDir, ctx.runId).filter((f) => f.author !== ctx.member).map((f) => `F${f.id}`);
  const assigned = openMessages(collaborationState(ctx.hordeDir, ctx.runId))
    .filter((m) => m.to === ctx.member && m.kind === "review-request" && /^A\d+$/.test(m.target) && m.state !== "responded")
    .map((m) => m.target);
  if (findings.length) {
    throw new Error(
      `horde: you are the verifier and ${findings.length} finding(s) by other members await your review: ` +
        `${findings.join(", ")}. Review each (any verdict, with its unchecked scope) before claiming an idea`,
    );
  }
  if (assigned.length) {
    const targets = [...new Set(assigned)];
    throw new Error(
      `horde: you are the verifier and ${targets.length} artifact review(s) assigned to you are open: ` +
        `${targets.join(", ")}. Review each (any verdict, with its unchecked scope) before claiming an idea`,
    );
  }
}

/** Findings of this run that already have an independent corroborator or a full review and overlap the idea. */
function reproducedOverlap(ctx: ActionContext, idea: Idea): string {
  if (!ctx.runId) return "";
  const state = collaborationState(ctx.hordeDir, ctx.runId);
  const settled = listFindingsForRun(ctx.hordeDir, ctx.runId).filter((f) =>
    f.supersededBy === undefined && (f.corroborators.length > 0 || findingReviewState(f, state.reviews, state.messages).status === "full"));
  const match = textOverlap(settled.map((f) => f.title), idea.text);
  if (!match || Math.max(match.jaccard, match.overlap) < CLUSTER_THRESHOLD) return "";
  const finding = settled[match.index];
  if (!finding) return "";
  return `\nNote: F${finding.id} ("${finding.title}") is already independently reproduced; a further reproduction adds nothing. Attach a new vector or distinct evidence with deltaOf: ${finding.id}, or take a different slice.`;
}

async function claimAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params } = ctx;
  checkVerifierClaim(ctx);
  const { idea, overlap } = await claimIdea(hordeDir, member, requireId(params));
  const warning = overlap
    ? `\nWarning: #${overlap.id} held by ${overlap.owner} covers a similar slice ("${overlap.text}"). ` +
      `Coordinate: take a distinct angle, or attach evidence to #${overlap.id} with a finding or contest.`
    : "";
  return { text: `Claimed #${idea.id}: ${idea.text}${warning}${reproducedOverlap(ctx, idea)}${droppedBeforeNote(ctx, idea.id)}`, id: idea.id };
}

/** The port a resource note names, if any, as a bare number so two notes can be compared. */
function notedPort(note: string | undefined): string | undefined {
  const match = /(?:\bport\s+|(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\]):)(\d{2,5})\b/i.exec(note ?? "");
  return match?.[1];
}

async function resourceAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params, runId } = ctx;
  const name = (params.text ?? "").trim() === "" ? params.name : params.text;
  if ((name ?? "").trim() === "") throw new Error("horde: resource needs its name in text (note holds the reuse pointer)");
  const { resource, reused, ownedByCaller } = await claimResource(hordeDir, member, {
    name,
    note: params.note,
    cleanup: params.cleanup,
    runId,
  });
  if (ownedByCaller) {
    return {
      text: `Resource R${resource.id} "${resource.name}" is already yours${resource.note ? ` (${resource.note})` : ""}`,
      id: resource.id,
    };
  }
  if (reused) {
    return {
      text:
        `Resource R${resource.id} "${resource.name}" is already claimed by ${resource.owner}${resource.ownerRunId ? ` in run ${resource.ownerRunId}` : " (legacy ownership)"}` +
        `${resource.note ? `: ${resource.note}` : ""}. Reuse it instead of rebuilding, and cite R${resource.id}.`,
      id: resource.id,
    };
  }
  // A lab that binds a port and registers no teardown keeps listening after the run, and the next
  // run's lab on that port talks to the stale server (#176).
  const port = notedPort(resource.note);
  const cleanupNote =
    port && !resource.cleanup
      ? ` Note: the note names a listening port but R${resource.id} has no cleanup. Claim it again with cleanup=<command that stops the server> so finalize tears it down.`
      : "";
  // Another resource already names this port, so a second server here would collide with (or talk
  // to) that one; point at it to reuse or reclaim instead of binding again (#176).
  const bound = port
    ? listResources(hordeDir).find((other) => other.id !== resource.id && notedPort(other.note) === port)
    : undefined;
  const boundNote = bound
    ? ` Note: R${bound.id} (${bound.owner}) already names port ${port}; reuse or reclaim it instead of starting a second server.`
    : "";
  return {
    text: `Claimed resource R${resource.id} "${resource.name}". Other members will reuse it${params.note ? ` (${params.note})` : ""}${cleanupNote}${boundNote}`,
    id: resource.id,
  };
}

function resourceLines(hordeDir: string): string[] {
  return listResources(hordeDir).map(
    (resource) =>
      `R${resource.id} ${resource.name} @${resource.owner}` +
      `${resource.note ? `: ${resource.note}` : ""}` +
      `${resource.reusers.length > 0 ? ` reuse=${resource.reusers.join(",")}` : ""}`,
  );
}

function resourcesAction({ hordeDir, siblings }: ActionContext): ActionResult {
  const own = resourceLines(hordeDir);
  const shared = siblingSections(siblings, "resources (reuse by path; cite the path, not the R#)", resourceLines);
  return { text: `${own.length === 0 ? "RESOURCES.md has no resources yet" : own.join("\n")}${shared}` };
}

/**
 * An answer that cites a superseded finding, or a finding amended or an artifact republished since
 * the proposal pinned it, ships a stale reading as the run's result, and one that never names a
 * finding filed after the run's first proposal ships without it. The proposer cites the current
 * text instead; a validator is refused until the proposer re-proposes.
 */
function staleAnswer(ctx: ActionContext, answer: { text: string; cites?: Record<string, string>; findingsMark?: number }): string | undefined {
  return answerStaleFor(ctx.hordeDir, requireRun(ctx), answer);
}

/** The same text, contested twice with no idea to wait on, is not proposed a third time unchanged. */
function checkRepeatedAnswer(runDir: string, text: string): void {
  const contests = unansweredContests(runDir, text);
  const last = contests.at(-1);
  if (!last || contests.length < REPEAT_CONTEST_LIMIT) return;
  throw new Error(
    `horde: this exact answer was contested ${contests.length} times, last by ${last.member}: ${oneLine(last.text, 160)}. ` +
      `Change the answer to address the contest, or settle it with ${last.member} first`,
  );
}

async function solvedAction(ctx: ActionContext): Promise<ActionResult> {
  const runId = requireRun(ctx);
  const runDir = path.join(ctx.hordeDir, "runs", runId);
  const text = ctx.params.text ?? "";
  const findingsMark = inheritedFindingsMark(runDir, findingsHighWater(ctx.hordeDir, runId));
  const stale = staleAnswer(ctx, { text, findingsMark });
  if (stale) throw new Error(`horde: the answer ${stale}; cite the current findings and propose again`);
  const unsettled = unsettledAnswerFacts(ctx, text);
  if (unsettled) throw new Error(`horde: the answer ${unsettled}; close the idea or resolve the claim first, or leave the fact out`);
  checkRepeatedAnswer(runDir, text);
  const cites = answerCitations(listFindingsForRun(ctx.hordeDir, runId), text, collaborationState(ctx.hordeDir, runId).artifacts);
  const { signal, alreadySolved } = await markSolved(ctx.hordeDir, runId, ctx.member, ctx.params.text, { cites, findingsMark });
  return {
    text: alreadySolved
      ? `A SOLVED proposal is already pending from ${signal.member}: ${signal.text}. Continue distinct claimed work while another member validates or contests it.`
      : `Proposed SOLVED: ${signal.text}. Another member must validate with 'horde confirm-solved' or refute it with 'horde contest-solved'. Continue distinct claimed work until the parent confirms coverage.`,
  };
}

/**
 * confirm-solved is independent validation only for the cited work the confirmer did not write, and
 * only once each artifact the answer rests on has a current-revision review by someone other than its
 * owner and the proposer (#144). A confirmer who wrote some cited items vouches for the rest; the
 * proposal is validated when the confirmations of its revision together cover every cited item, so a
 * run where every member wrote something the answer cites can still validate it (#189).
 */
function confirmationCoverage(ctx: ActionContext, runId: string, proposal: { member: string; text: string }): ConfirmationCoverage {
  const unreviewed = answerArtifactsLackingReview(ctx.hordeDir, runId, proposal.text, proposal.member);
  if (unreviewed.length) {
    throw new Error(
      `horde: the answer names ${unreviewed.join(", ")}, which nobody other than its owner and the proposer has reviewed at the current revision; ` +
        "an independent current-revision review of each cited artifact is required before the answer is validated.",
    );
  }
  const owners = answerCitationOwners(ctx.hordeDir, runId, proposal.text);
  const required = [...owners.keys()];
  const covers = required.filter((target) => owners.get(target) !== ctx.member);
  if (ctx.member !== proposal.member && required.length > 0 && covers.length === 0) {
    throw new Error(
      `horde: you wrote every item this answer cites (${required.join(", ")}), so your confirmation covers none of it; ` +
        "a member who did not write them must confirm it.",
    );
  }
  return { required, covers };
}

async function confirmSolvedAction(ctx: ActionContext): Promise<ActionResult> {
  const runId = requireRun(ctx);
  const proposal = readSolved(path.join(ctx.hordeDir, "runs", runId));
  const stale = proposal ? staleAnswer(ctx, proposal) : undefined;
  if (stale) {
    // A superseded cited finding needs a changed answer; an amended finding or republished artifact
    // still names live evidence, so the parent re-pins the proposal to the current revision and a
    // validator confirms the refreshed proposal rather than waiting for a hand re-proposal (#151 item 4).
    throw new Error(
      /\bsuperseded\b/.test(stale)
        ? `horde: the pending answer ${stale}; it cannot be validated until ${proposal?.member} re-proposes against the current findings`
        : `horde: the pending answer ${stale}; wait for it to be re-pinned to the current revision, then validate the refreshed proposal`,
    );
  }
  const unsettled = proposal ? unsettledAnswerFacts(ctx, proposal.text) : undefined;
  if (unsettled) throw new Error(`horde: the pending answer ${unsettled}; close the idea or resolve the claim before validating it`);
  const coverage = proposal ? confirmationCoverage(ctx, runId, proposal) : undefined;
  const answer = await confirmSolved(ctx.hordeDir, runId, ctx.member, ctx.params.text, { revision: ctx.params.revision, coverage });
  if (!answer.ok) throw new Error(`horde: ${answer.reason}`);
  if (answer.reason === "partial") {
    return {
      text:
        `Recorded your confirmation for the cited work you did not write (${coverage?.covers.join(", ")}). ` +
        `You wrote the rest, so the answer is validated once a member who did not write ${answer.remaining?.join(", ")} confirms it. Finish your claimed work.`,
      confirmation: "partial",
    };
  }
  if (answer.reason !== "validated") {
    return {
      text: `Recorded your confirmation; the proposal was already validated by ${answer.by}. Finish your claimed work.`,
      confirmation: "additional",
    };
  }
  const joined = answer.with?.length ? ` together with ${answer.with.join(", ")}, whose confirmations cover the cited work you wrote` : "";
  return {
    text: `Validated the SOLVED proposal${joined}. Finish your claimed work; the parent will wind down once any coverage requirement is satisfied.`,
    confirmation: "credited",
  };
}

async function contestSolvedAction(ctx: ActionContext): Promise<ActionResult> {
  const answer = await contestSolved(ctx.hordeDir, requireRun(ctx), ctx.member, ctx.params.text, ctx.params.revision);
  if (!answer.ok) throw new Error(`horde: ${answer.reason}`);
  const named = new Set(contestBlockers(ctx.params.text ?? ""));
  const waits = listIdeas(ctx.hordeDir).some((idea) => named.has(idea.id) && (idea.mark === " " || idea.mark === "~"));
  const next = waits
    ? "The proposal reopens once the open ideas you named are done or ruled out."
    : "Your contest names no open idea, so the proposal does not reopen on its own: if one change would settle it, send the proposer a blocking message naming that change.";
  return {
    text: `Contested the SOLVED proposal: ${oneLine(ctx.params.text ?? "", 160) || "not yet established"}. Work continues; the parent will clear the pause. ${next}`,
  };
}

/** A result line that reports a confirmed negative: the lead is dead, not merely finished. */
const NEGATIVE_RESULT =
  /\b(?:not (?:exploitable|vulnerable|reachable|reproducible|affected)|does not reproduce|could not reproduce|cannot be reproduced|confirmed negative|negative result|dead end|ruled? out|no (?:vulnerability|exploit|issue|bug|weakness) (?:found|present|exists))\b/i;

async function doneAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params } = ctx;
  const note = closeNote(params) ?? "";
  // Four confirmed negatives were recorded only as done notes and prose, so the next run on the
  // same target re-walked them. A negative closes with rule-out, which later runs can read.
  const negative = NEGATIVE_RESULT.exec(note);
  if (negative) {
    throw new Error(
      `horde: "${negative[0]}" reads as a confirmed negative; close #${requireId(params)} with 'horde rule-out', the same note and unchecked=<checks not performed> so later runs do not retry it. ` +
        "Use done only for work that produced a result.",
    );
  }
  const survivor = requireDuplicateTarget(listIdeas(hordeDir), requireId(params), note);
  const idea = await finishIdea(hordeDir, member, requireId(params), note || undefined);
  return closedIdea(ctx, idea, `Done #${idea.id}: ${idea.text}${scopeNotes(hordeDir, idea, survivor)}`);
}

/** Receipt notes on whose result a duplicate's scope rests, for the idea just closed. */
function scopeNotes(hordeDir: string, closed: Idea, survivor: Idea | undefined): string {
  return duplicateCloseNote(closed, survivor) + inheritedScopeNote(listIdeas(hordeDir), closed);
}

async function dropAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params, runId } = ctx;
  const id = requireId(params);
  const idea = await dropIdea(hordeDir, member, id, closeNote(params), { author: ideaAuthor(hordeDir, runId, id) });
  return closedIdea(ctx, idea, `Dropped #${idea.id}: ${idea.text}`);
}

async function ruleOutAction(ctx: ActionContext): Promise<ActionResult> {
  const { hordeDir, member, params } = ctx;
  if (params.unchecked === undefined) {
    throw new Error(
      "horde: rule-out needs unchecked: the checks this negative did not perform, empty only when the whole idea was " +
        "checked, so nobody cites it as coverage of a check that was never made",
    );
  }
  const survivor = requireDuplicateTarget(listIdeas(hordeDir), requireId(params), closeNote(params));
  const idea = await ruleOutIdea(hordeDir, member, requireId(params), closeNote(params), params.unchecked);
  return closedIdea(ctx, idea, `Ruled out #${idea.id}: ${idea.note ?? "dead end"}${scopeNotes(hordeDir, idea, survivor)}`);
}

/**
 * The receipt of a proposal or its validation names the rule-outs the answer cites that declared
 * unchecked scope, so neither the proposer nor the validator reads them as full coverage.
 */
function notingScopedRuleOuts(handler: ActionHandler): ActionHandler {
  return async (ctx) => {
    const result = await handler(ctx);
    const answer = ctx.params.action === "solved" ? ctx.params.text : ctx.runId ? readSolved(path.join(ctx.hordeDir, "runs", ctx.runId))?.text : undefined;
    if (!answer) return result;
    const scoped = listIdeas(ctx.hordeDir).flatMap((idea) => {
      const unchecked = ruleOutUnchecked(idea);
      return unchecked && new RegExp(`(?<![\\w#])#${idea.id}\\b`).test(answer) ? [`#${idea.id} (not checked: ${unchecked})`] : [];
    });
    if (!scoped.length) return result;
    return { ...result, text: `${result.text}\nNote: the answer cites rule-outs that declared unchecked scope: ${scoped.join("; ")}. They are not coverage of those checks; the answer should say so or leave them out.` };
  };
}

const REVIEW_METHODS = ["reproduced", "tested", "derived", "sourced"] as const;
const REVIEW_STATUS_LABELS: Record<string, string> = {
  limited: "reviewed with unchecked scope",
  unreviewed: "not reviewed",
  disputed: "refuted by a review",
  legacy: "carrying a verified label and no review",
};
const REVIEW_RECORD_NAMED = 8;

/**
 * How the findings an answer cites were reviewed: the strongest method a supporting review of each
 * current revision records, and the findings short of a full-scope review. Undefined when the answer
 * cites no finding, or when every cited finding has a full-scope review and was reproduced.
 */
export function citedReviewRecord(hordeDir: string, runId: string, answer: string): string | undefined {
  const cited = listFindingsForRun(hordeDir, runId).filter((f) => f.supersededBy === undefined && new RegExp(`\\bF${f.id}\\b`).test(answer));
  if (!cited.length) return undefined;
  const { reviews, messages } = collaborationState(hordeDir, runId);
  const methods = new Map<string, number>();
  const short = new Map<string, string[]>();
  for (const finding of cited) {
    const state = findingReviewState(finding, reviews, messages);
    const latest = [...new Map(state.reviews.map((r) => [r.actor, r])).values()].filter((r) => r.verdict === "supports" || r.verdict === "partially-supports");
    const method = REVIEW_METHODS.find((m) => latest.some((r) => r.support === m));
    if (method) methods.set(method, (methods.get(method) ?? 0) + 1);
    if (state.status !== "full") short.set(state.status, [...(short.get(state.status) ?? []), `F${finding.id}`]);
  }
  if (!short.size && methods.get("reproduced") === cited.length) return undefined;
  const methodText = REVIEW_METHODS.filter((m) => methods.has(m)).map((m) => `${methods.get(m)} ${m}`).join(", ") || "no supporting review";
  const named = (ids: string[]): string => ids.length > REVIEW_RECORD_NAMED ? `${ids.slice(0, REVIEW_RECORD_NAMED).join(", ")} and ${ids.length - REVIEW_RECORD_NAMED} more` : ids.join(", ");
  const shortText = [...short].map(([status, ids]) => `${ids.length} ${REVIEW_STATUS_LABELS[status] ?? status} (${named(ids)})`).join("; ");
  const fullCount = cited.length - [...short.values()].reduce((sum, ids) => sum + ids.length, 0);
  return `Note: the reviews of the ${cited.length} cited finding${cited.length === 1 ? "" : "s"} record, by strongest method, ${methodText}; ` +
    `${fullCount} ${fullCount === 1 ? "has" : "have"} a full-scope review${shortText ? `, ${shortText}` : ""}. ` +
    "The answer and a confirmation state method and coverage as these reviews record them, " +
    "and a check they mention is filed as evidence first (attach or review).";
}

/** The receipt of a proposal or its validation states the review record of the cited findings (#208). */
function notingReviewRecord(handler: ActionHandler): ActionHandler {
  return async (ctx) => {
    const result = await handler(ctx);
    if (!ctx.runId) return result;
    const answer = ctx.params.action === "solved" ? ctx.params.text : readSolved(path.join(ctx.hordeDir, "runs", ctx.runId))?.text;
    const note = answer ? citedReviewRecord(ctx.hordeDir, ctx.runId, answer) : undefined;
    return note ? { ...result, text: `${result.text}\n${note}` } : result;
  };
}

const HANDLERS: Partial<Record<HordeToolParams["action"], ActionHandler>> = {
  list: listAction,
  post: postAction,
  idea: ideaAction,
  claim: claimAction,
  done: doneAction,
  drop: dropAction,
  "rule-out": ruleOutAction,
  finding: findingAction,
  findings: ({ hordeDir, runId }) => ({ text: findingSummaries(hordeDir, runId ?? "") }),
  fact: factAction,
  facts: factsAction,
  assert: assertAction,
  confirm: claimStateAction(confirmClaim, "Confirmed"),
  contest: claimStateAction(contestClaim, "Contested"),
  retract: claimStateAction(retractClaim, "Retracted"),
  supersede: claimStateAction(supersedeClaim, "Superseded"),
  claims: claimsAction,
  resource: resourceAction,
  resources: resourcesAction,
  solved: notingReviewRecord(notingScopedRuleOuts(solvedAction)),
  "confirm-solved": notingReviewRecord(notingScopedRuleOuts(confirmSolvedAction)),
  "contest-solved": contestSolvedAction,
  concerns: concernsAction,
  verify: verifyAction,
  amend: amendAction,
};

export async function runHordeAction(
  hordeDir: string,
  member: string,
  params: HordeToolParams,
  runId: string | undefined = process.env.PI_HORDE_RUN,
  tracking: { attempt?: string; requestId?: string; role?: string | undefined; siblings?: SiblingHorde[] | undefined } = {},
): Promise<ActionResult> {
  const cleanStop = Boolean(runId && cleanStopRequestedFor(hordeDir, runId, member));
  const { role, siblings = [], ...eventTracking } = tracking;
  const ctx: EventContext = { hordeDir, runId: runId ?? "", actor: member, ...eventTracking, requestId: params.requestId ?? tracking.requestId };
  if (COLLABORATION_ACTIONS.has(params.action)) {
    if (!runId) throw new Error("horde: collaboration needs an active run");
    return runCollaborationAction(ctx, params);
  }
  const handler = HANDLERS[params.action];
  if (!handler) throw new Error(`horde: unknown action '${params.action}'`);
  const reads = ["list", "findings", "facts", "claims", "resources", "concerns"];
  const audit = Boolean(runId && !reads.includes(params.action));
  const intent = audit ? await recordEvent({ ...ctx, requestId: ctx.requestId ? `${ctx.requestId}:intent` : undefined }, params.action, { outcome: "intent", payload: { input: params } }) : undefined;
  try {
    const refused = cleanStop && NEW_WORK_ACTIONS.has(params.action);
    const result = refused ? { text: CLEAN_STOP_NOTICE } : await handler({ hordeDir, member, params, runId, cleanStop, role, siblings });
    // A refusal and a no-op both record `noop`; the no-op keeps `result.noop` so the graph and the
    // report can tell an absorbed duplicate from refused work.
    if (audit) await recordEvent(ctx, params.action, { outcome: refused || result.noop ? "noop" : "applied", payload: { input: params, result }, parents: intent ? [intent.eventId] : [] });
    return result;
  } catch (error) {
    if (audit) await recordEvent(ctx, params.action, { outcome: "rejected", payload: { input: params, error: String(error) }, parents: intent ? [intent.eventId] : [] });
    throw error;
  }
}
