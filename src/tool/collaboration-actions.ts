import * as fs from "node:fs";
import * as path from "node:path";
import { dataNonce, frameData } from "../envelope.js";
import { listFindingsForRun } from "../ledger/findings.js";
import { requireParam, requireText } from "../ledger/files.js";
import { artifactSuccessor, collaborationState, declaresOutOfClaim, hasUncheckedScope, openMessages, projectCollaboration } from "../ledger/collaboration.js";
import type { ArtifactRecord, CollaborationState, PeerMessage } from "../ledger/collaboration.js";
import { cleanStopFor } from "../ledger/run-signals.js";
import { readEvents, transactEvent } from "../ledger/events.js";
import type { EventContext, EventDraft } from "../ledger/events.js";
import { currentTarget, targetInfo, retainArtifact, hashText } from "./collaboration-target.js";
import { collaborationView, inspectRecord } from "./collaboration-view.js";
import { resourceTransition } from "./resource-contract.js";
import type { HordeToolParams } from "./params.js";

export const COLLABORATION_ACTIONS = new Set(["inbox", "message", "ack", "respond", "resolve", "defer", "attach", "review", "reattest", "artifact", "resource-state", "collaboration", "inspect"]);

/** Peer-authored free-text fields in the read-action output; their values are framed as data. */
const PEER_BODY_FIELDS = new Set(["text", "response", "resolution"]);

/**
 * Recursively frame the peer-authored body fields of a read-action result, leaving ids, states,
 * hashes, revisions and every other field untouched so the output stays valid JSON (#55).
 */
function frameBodies(value: unknown, nonce: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => frameBodies(entry, nonce));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] =
        PEER_BODY_FIELDS.has(key) && typeof entry === "string" ? frameData(entry, nonce) : frameBodies(entry, nonce);
    }
    return out;
  }
  return value;
}
interface CollaborationCommand {
  ctx: EventContext;
  state: CollaborationState;
  params: HordeToolParams;
  seq: number;
}

function evidenceRefs(state: CollaborationState, refs: string[] = []): string[] {
  const resolved: string[] = [];
  for (const id of refs) {
    if (state.evidence.some((e) => e.id === id)) {
      resolved.push(id);
      continue;
    }
    // A review already names the evidence it rests on, so a member who cites the V# instead of its
    // E# is accepted and resolved to that evidence rather than rejected into a retry (#150). A
    // review with no evidence has nothing to stand in for and is still refused.
    const review = state.reviews.find((r) => r.id === id);
    if (review) {
      if (review.evidence.length === 0) {
        throw new Error(`horde: ${id} is a review with no recorded evidence to cite; attach evidence to its target first`);
      }
      resolved.push(...review.evidence);
      continue;
    }
    // A peer message names its evidence the same way: what it was sent with, then what it was
    // answered with. Citing the Q# was the one rejection left where the record held the answer (#151).
    const message = state.messages.find((m) => m.id === id);
    if (message) {
      const cited = [...message.evidence, ...(message.responseEvidence ?? [])];
      if (cited.length === 0) {
        throw new Error(`horde: ${id} is a message with no recorded evidence to cite; attach evidence to its target (${message.target}) first, or name ${id} as the target`);
      }
      resolved.push(...cited);
      continue;
    }
    // Evidence ids share the event counter, so the E# of the event that recorded V#, A# or Q# is
    // the guess a member makes when it knows the record but not its evidence.
    const recorded = recordedAtEvent(state, id);
    if (recorded) throw new Error(`horde: ${id} is the event that recorded ${recorded.id}, not evidence; ${recorded.hint}`);
    const kind = /^[A-Z]\d+$/.test(id) && !id.startsWith("E") ? `; ${id} is not evidence, refs take E# ids (attach evidence first, or name ${id} as the target)` : "";
    throw new Error(`horde: unknown evidence ${id}${kind}`);
  }
  // A member may cite both a review and its evidence, or two reviews sharing evidence; keep the
  // first mention of each E# so parents and revision checks see each exactly once.
  return [...new Set(resolved)];
}

function recordedAtEvent(state: CollaborationState, id: string): { id: string; hint: string } | undefined {
  const seq = /^E(\d+)$/.exec(id)?.[1];
  if (!seq) return undefined;
  const review = state.reviews.find((r) => r.id === `V${seq}`);
  if (review) return { id: review.id, hint: `cite ${review.id}'s evidence instead: ${review.evidence.join(", ") || "none recorded"}` };
  const artifact = state.artifacts.find((a) => a.id === `A${seq}`);
  if (artifact) return { id: artifact.id, hint: `attach evidence to ${artifact.id} first, or name ${artifact.id} as the target` };
  const message = state.messages.find((m) => m.id === `Q${seq}`);
  if (message) return { id: message.id, hint: `cite the evidence on ${message.id} instead: ${[...message.evidence, ...(message.responseEvidence ?? [])].join(", ") || "none recorded"}` };
  return undefined;
}

/** Name the stale ref and both revisions, so a retry does not have to guess which evidence to replace. */
function staleEvidence(state: CollaborationState, refs: string[], target: string, revision: string): string | undefined {
  const stale = refs.map((id) => state.evidence.find((e) => e.id === id)).find((e) => e && (e.target !== target || e.revision !== revision));
  if (!stale) return undefined;
  return `${stale.id} is recorded against ${stale.target}@${stale.revision.slice(0, 12)}; the current target is ${target}@${revision.slice(0, 12)}`;
}

function newMessage(c: CollaborationCommand): EventDraft {
  const { ctx, state, params: p, seq } = c;
  const target = requireParam(p.target, "target", p.action);
  const info = targetInfo(ctx, state, target);
  const to = p.to ?? info.owner;
  const task = path.join(ctx.hordeDir, "runs", ctx.runId, "TASK.md");
  const count = fs.existsSync(task) ? Number(/^Members: (\d+)/m.exec(fs.readFileSync(task, "utf8"))?.[1]) : 0;
  if (!/^member-[1-9]\d*$/.test(to) || (count && Number(to.slice(7)) > count)) throw new Error("horde: recipient must be a member of this run");
  // The recipient defaults to the target's owner, which is the sender itself on its own work.
  if (to === ctx.actor) throw new Error(`horde: a message cannot be addressed to its sender; ${target} is yours, name another member with to=member-N`);
  if (p.revision && p.revision !== info.revision) throw new Error("horde: target changed; inspect current revision");
  const message: PeerMessage = {
    id: `Q${seq}`, sender: ctx.actor, to, target, revision: info.revision, kind: p.kind ?? "question",
    text: requireText(p.text, "message"), blocking: p.blocking ?? ["challenge", "blocker"].includes(p.kind ?? ""),
    evidence: evidenceRefs(state, p.refs), state: "pending", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), deliveries: {},
  };
  return { payload: { message }, parents: message.evidence };
}

function transition(c: CollaborationCommand): EventDraft {
  const { ctx, state, params: p } = c;
  const m = state.messages.find((entry) => entry.id === p.target);
  if (!m) throw new Error("horde: unknown message Q#");
  if (m.state === "resolved") throw new Error("horde: message is already closed; create a new request");
  // A deferred request is disclosed debt, not a closed thread: the recipient may still answer it
  // and the sender may still resolve it. Otherwise a blocking challenge deferred before any
  // response could never be cleared by anyone.
  if (m.state === "deferred" && p.action !== "resolve" && p.action !== "respond") throw new Error("horde: a deferred request takes a response from its recipient or a resolution from its sender");
  const closing = p.action === "resolve" || p.action === "defer";
  if (closing ? ctx.actor !== m.sender : ctx.actor !== m.to) throw new Error("horde: recipient acknowledges/responds; sender resolves/defers after review");
  // A direct answer shows the request was seen: `ack` only signals intent, so `respond` implies it.
  const text = requireText(p.text, p.action);
  const refs = evidenceRefs(state, p.refs);
  if (p.action === "resolve" && m.blocking) validateResolution(c, m, refs);
  if (p.action !== "ack" && p.action !== "respond" && p.action !== "resolve" && p.action !== "defer") throw new Error("horde: invalid message transition");
  const status = { ack: "acknowledged", respond: "responded", resolve: "resolved", defer: "deferred" }[p.action];
  const responseTarget = p.action === "respond" || p.action === "resolve" ? responseSubject(c, m) : undefined;
  if (p.action === "respond") {
    const revision = targetInfo(ctx, state, responseTarget!).revision;
    if (p.revision !== revision) throw new Error(`horde: respond requires ${responseTarget}@${revision}; use responseTarget for a related correction, not another target's hash`);
  }
  return { payload: { transition: { id: m.id, state: status, text, revision: p.revision, responseTarget }, refs }, parents: [m.id, ...refs] };
}

function responseSubject(c: CollaborationCommand, m: PeerMessage): string {
  const target = c.params.responseTarget ?? m.responseTarget ?? currentTarget(c.ctx, m.target);
  if (target === m.target || target === currentTarget(c.ctx, m.target)) return currentTarget(c.ctx, target);
  const finding = listFindingsForRun(c.ctx.hordeDir, c.ctx.runId).find((f) => `F${f.id}` === target);
  if (/^I\d+$/.test(m.target) && finding?.ideaId === Number(m.target.slice(1))) return currentTarget(c.ctx, target);
  throw new Error("horde: responseTarget must be the challenged target, its successor, or a finding attached to the challenged idea");
}

/**
 * A blocking request closes on the recipient's response plus a supporting check of the current
 * revision: the sender's own review on a challenge, or the recipient's review when the sender owns
 * the target and so may not review it. Before any response the sender may still withdraw its own
 * challenge on an F# or A#: a challenger that verified the claim itself, or watched others verify
 * it, records a supporting review of the current revision and cites evidence on it. Limits that
 * review discloses stay acceptance debt on the review record; the withdrawal clears only the dispute.
 */
function validateResolution(c: CollaborationCommand, m: PeerMessage, refs: string[]): void {
  if (m.sender === m.to) throw new Error("horde: a blocking request needs an independent resolver");
  const withdrawal = m.responseRevision === undefined;
  const target = responseSubject(c, m);
  const reviewable = /^[AF]\d+$/.test(target);
  if (refs.length === 0 || (withdrawal && !reviewable) || (!withdrawal && !["responded", "deferred"].includes(m.state))) {
    throw new Error("horde: blocking resolution needs a response and evidence");
  }
  const { owner, revision } = targetInfo(c.ctx, c.state, target);
  if ((c.params.revision ?? m.responseRevision ?? revision) !== revision) throw new Error(`horde: response is stale; explicitly review and resolve ${target}@${revision}, or ask the owner to respond again`);
  if (!refs.some((id) => c.state.evidence.some((e) => e.id === id && e.target === target && e.revision === revision))) {
    const detail = staleEvidence(c.state, refs, target, revision) ?? `none of ${refs.join(", ")} targets ${target}@${revision.slice(0, 12)}`;
    throw new Error(`horde: resolution evidence must address the current response target revision: ${detail}; attach evidence to that revision first`);
  }
  if (!reviewable) return;
  if (owner === c.ctx.actor) requireRecipientReview(c, m, target, revision, withdrawal);
  else requireOwnReview(c, target, revision, withdrawal);
}

/** A challenger settles its own dispute: its latest review of the current revision must support. */
function requireOwnReview(c: CollaborationCommand, target: string, revision: string, withdrawal: boolean): void {
  const review = c.state.reviews.findLast((r) => r.target === target && r.revision === revision && r.actor === c.ctx.actor);
  if (!review || review.verdict !== "supports") {
    throw new Error(withdrawal
      ? `horde: no response yet; to withdraw your own challenge, record a supporting review of ${target}@${revision.slice(0, 12)} and cite evidence on it`
      : "horde: resolve requires your supporting review of the current revision; finding limitations remain acceptance debt");
  }
  if (!withdrawal && target.startsWith("A") && hasUncheckedScope(review.unchecked)) throw new Error("horde: resolve requires your supporting review of the current revision; finding limitations remain acceptance debt");
}

/**
 * The owner of the target cannot review it, so a request it sent about its own work (a re-review
 * after a correction) resolves on the recipient's supporting review of the current revision. The
 * refusal names what is missing, since telling the owner to review its own artifact leads nowhere.
 */
function requireRecipientReview(c: CollaborationCommand, m: PeerMessage, target: string, revision: string, withdrawal: boolean): void {
  const review = c.state.reviews.findLast((r) => r.target === target && r.revision === revision && r.actor === m.to);
  const short = `${target}@${revision.slice(0, 12)}`;
  const prefix = `horde: ${target} is yours, so ${m.id} resolves on ${m.to}'s review`;
  if (!review || review.verdict !== "supports") {
    const missing = review ? `${review.id} is ${review.verdict}, not supports` : `no supporting review of ${short} by ${m.to} yet`;
    throw new Error(`${prefix}: ${missing}; ask ${m.to} to review the current revision`);
  }
  if (!withdrawal && target.startsWith("A") && hasUncheckedScope(review.unchecked)) {
    throw new Error(`${prefix}: ${review.id} left unchecked: ${review.unchecked}; ask ${m.to} for a full review of ${short}`);
  }
}

function attachEvidence(c: CollaborationCommand): EventDraft {
  const { ctx, state, params: p, seq } = c;
  const target = requireParam(p.target, "target", p.action);
  const info = targetInfo(ctx, state, target);
  if (p.revision && p.revision !== info.revision) throw new Error("horde: target revision changed");
  const file = p.artifactPath ? retainArtifact(ctx, p.artifactPath) : {};
  const text = requireText(p.text, "attach");
  // Contradicting evidence on an idea is how a lead dies; the record that outlives the run is a rule-out.
  const ruleOutHint = p.relation === "contradicts" && /^I\d+$/.test(target)
    ? { note: `${target} has contradicting evidence: a rule-out candidate. If this closes the lead, its owner (${info.owner}) should 'horde rule-out' it with this evidence as the reason so later runs do not retry it.` }
    : {};
  return { payload: { evidenceRecord: { id: `E${seq}`, actor: ctx.actor, target, revision: info.revision,
    relation: p.relation ?? "extends", text, ...file },
    ...(p.relation === "contradicts" ? automaticChallenge(c, target, info, text, [`E${seq}`]) : {}), ...ruleOutHint } };
}

function publishArtifact(c: CollaborationCommand): EventDraft {
  const { ctx, state, params: p, seq } = c;
  const existing = p.target ? state.artifacts.find((a) => a.id === p.target) : undefined;
  if (p.target && !existing) throw new Error("horde: unknown artifact A#");
  if (existing && existing.owner !== ctx.actor) throw new Error("horde: only the artifact owner may publish its revision; request a repair");
  if (existing && p.revision !== existing.hash) throw new Error("horde: publish requires the previous revision hash");
  const successor = existing && artifactSuccessor(state.artifacts, existing.id);
  if (successor) throw new Error(`horde: ${existing.id} was superseded by ${successor.id}; publish a revision of ${successor.id} instead`);
  const supersedes = supersededArtifact(c, existing);
  const retained = retainArtifact(ctx, requireParam(p.artifactPath, "artifactPath", p.action));
  const kind = p.artifactKind ?? existing?.kind ?? "runnable";
  if (existing && kind !== (existing.kind ?? "runnable")) throw new Error("horde: artifact kind is immutable; publish a distinct artifact for a different acceptance contract");
  if (supersedes && kind !== (supersedes.kind ?? "runnable")) throw new Error(`horde: ${supersedes.id} is a ${supersedes.kind ?? "runnable"} artifact; its replacement must be the same kind`);
  if (kind === "document" && !/\.(?:md|markdown|txt|rst|adoc|pdf)$/i.test(retained.path)) {
    throw new Error("horde: document artifacts require a document extension (.md, .txt, .rst, .adoc, .pdf); executable outputs require artifactKind=runnable");
  }
  if (supersedes && supersedes.hash === retained.hash) throw new Error(`horde: ${retained.path} is byte-identical to ${supersedes.id}; a replacement must change the file`);
  // A republish that leaves out target= would mint a second id for the same file, and reviews and
  // challenges then split between the two (#232). The refusal names the call that revises it.
  const twin = existing || supersedes ? undefined : state.artifacts.find((a) =>
    a.owner === ctx.actor && a.path === retained.path && (a.kind ?? "runnable") === kind && !artifactSuccessor(state.artifacts, a.id));
  if (twin) {
    throw new Error(`horde: you already published ${retained.path} as ${twin.id}; to publish its next revision pass target=${twin.id} revision=${twin.hash}`);
  }
  const criteria = requireParam(p.criteria, "criteria", p.action);
  const dependencies = (p.dependsOn ?? []).map((target) => ({ target, revision: targetInfo(ctx, state, target).revision }));
  if (dependencies.some((d) => d.target === p.target)) throw new Error("horde: artifact cannot depend on itself");
  if (existing && existing.hash === retained.hash && (existing.criteria !== criteria || JSON.stringify(existing.dependencies) !== JSON.stringify(dependencies))) {
    throw new Error("horde: changing criteria or dependencies requires a new file revision so prior reviews cannot transfer to a different contract");
  }
  // A revision other artifacts pin is a frozen contract: re-hashing it goes stale for every
  // dependent, so the change is announced, and reviewers can reattest when behaviour is unchanged.
  const dependents = existing ? state.artifacts.filter((a) => a.id !== existing.id && a.dependencies.some((d) => d.target === existing.id)).map((a) => a.id) : [];
  if (existing && existing.hash !== retained.hash && dependents.length && !p.text?.trim()) {
    throw new Error(`horde: ${existing.id}@${existing.hash.slice(0, 12)} is pinned by ${dependents.join(", ")}; prefer a follow-up finding or artifact, or republish with text= naming the change and whether behaviour is unchanged so dependents can reattest`);
  }
  const changeNote = existing && existing.hash !== retained.hash && p.text?.trim() ? { changeNote: p.text.trim() } : {};
  const replaces = supersedes?.id ?? existing?.supersedes;
  return { payload: { artifact: { id: existing?.id ?? `A${seq}`, kind, owner: ctx.actor, ...retained,
    criteria, dependencies, ...changeNote, ...(replaces ? { supersedes: replaces } : {}) }, ...(dependents.length ? { dependents } : {}) }, parents: evidenceRefs(state, p.refs) };
}

/**
 * The artifact a new artifact replaces with `supersedes: N` (A#N). Any member may publish the
 * corrected replacement of another member's artifact, as with findings; requests on the old one
 * then resolve against the replacement. A republish keeps the link it was first published with.
 */
function supersededArtifact(c: CollaborationCommand, existing: ArtifactRecord | undefined): ArtifactRecord | undefined {
  const { state, params: p } = c;
  if (p.supersedes === undefined) return undefined;
  const id = `A${p.supersedes}`;
  if (existing) throw new Error(`horde: supersedes is set when the replacement is first published; ${existing.id} is already published`);
  const target = state.artifacts.find((a) => a.id === id);
  if (!target) throw new Error(`horde: supersedes names ${id}, which is not an artifact in this run`);
  const successor = artifactSuccessor(state.artifacts, id);
  if (successor) throw new Error(`horde: ${id} was already superseded by ${successor.id}; supersede ${successor.id} instead`);
  return target;
}

const CITED_FINDINGS_NAMED = 8;

/**
 * A correction on an artifact opens a request on that artifact only. The findings it depends on
 * often state the same detail, and one kept a wrong step number after the document that quoted it
 * was corrected (#162). The tool cannot tell which finding carries the error, so the reviewer,
 * who can, is told which findings to check. A roster that depended on 23 findings named all 23
 * (#232), so a long list is cut to its first few ids and a count.
 */
function citedFindingsNote(c: CollaborationCommand, target: string, owner: string): string | undefined {
  const artifact = c.state.artifacts.find((a) => a.id === target);
  const findings = [...new Set((artifact?.dependencies ?? []).map((d) => d.target).filter((id) => /^F\d+$/.test(id)))];
  if (!findings.length) return undefined;
  const hidden = findings.length - CITED_FINDINGS_NAMED;
  const named = hidden > 0
    ? `${findings.length} findings (${findings.slice(0, CITED_FINDINGS_NAMED).join(", ")} and ${hidden} more)`
    : findings.join(", ");
  return `V${c.seq}: your correction opens a request to ${owner} on ${target} only. ${target} depends on ${named}: ` +
    `if ${findings.length === 1 ? "it states" : "one of them states"} the detail you corrected, review that finding with the same correction so its owner amends it too.`;
}

function recordReview(c: CollaborationCommand): EventDraft {
  const { ctx, state, params: p, seq } = c;
  const target = requireParam(p.target, "target", p.action);
  const info = targetInfo(ctx, state, target);
  if (!/^[FA]\d+$/.test(target)) throw new Error("horde: review targets an F# or A#");
  if (info.owner === ctx.actor) throw new Error("horde: an independent review needs another member");
  if (p.revision !== info.revision) throw new Error("horde: review must name the current revision from inspect");
  if (!["reproduced", "tested", "derived", "sourced"].includes(p.support ?? "")) throw new Error("horde: review needs non-speculative support");
  const refs = [...evidenceRefs(state, p.refs)];
  if (!refs.length && !p.evidenceText) throw new Error("horde: attach evidence before reviewing or supply evidenceText for an atomic evidence+review");
  if (!p.verdict || p.unchecked === undefined) throw new Error("horde: review needs verdict and unchecked (empty only for full coverage)");
  const stale = staleEvidence(state, refs, target, info.revision);
  if (stale) throw new Error(`horde: review evidence must address this exact target revision: ${stale}; attach fresh evidence to the current revision or pass evidenceText`);
  const text = requireText(p.text, "review");
  const checked = requireParam(p.checked, "checked", p.action);
  const evidenceRecord = p.evidenceText === undefined ? undefined : {
    id: `E${seq}`, actor: ctx.actor, target, revision: info.revision,
    relation: p.verdict === "refutes" ? "contradicts" : p.verdict === "supports" ? "supports" : "extends",
    text: requireParam(p.evidenceText, "evidenceText", p.action), ...(p.artifactPath ? retainArtifact(ctx, p.artifactPath) : {}),
  };
  if (evidenceRecord) refs.push(evidenceRecord.id);
  const limits = p.limits?.trim();
  const correction = p.correction?.trim();
  // A partial verdict refutes nothing: its unchecked scope is coverage debt that the acceptance
  // names and a full review settles. A refutation is an objection the owner must answer, and so is
  // a named factual correction: two wrong line citations in a supporting review shipped unchanged.
  const objection = p.verdict === "refutes" ? text : correction ? `Correction requested in V${seq}: ${correction}` : undefined;
  // `unchecked` is graded from its presence, so a disclosure the reviewer calls out-of-claim would still
  // read as limited coverage. The tool cannot tell which field the prose belongs in; say so on the receipt (#207).
  const outOfClaim = hasUncheckedScope(p.unchecked) && declaresOutOfClaim(p.unchecked)
    ? `V${seq}: your unchecked text says it lies outside the claim or criteria. unchecked is for gaps inside the stated claim and grades this review as limited coverage; disclosures outside it belong in limits, which the acceptance records without limiting the review. If that is what you meant, record the review again with it in limits and unchecked empty or "none" (your latest review of the revision is the one that counts).`
    : undefined;
  const stop = objection ? cleanStopFor(ctx.hordeDir, ctx.runId, info.owner) : undefined;
  const ownerStopping = stop?.label === "stop-clean";
  const correctionNote = ownerStopping
    ? `V${seq}: ${info.owner} is wrapping up after stop-clean, so no blocking request was opened.`
    : correction ? citedFindingsNote(c, target, info.owner) : undefined;
  const notes = [outOfClaim, correctionNote].filter(Boolean);
  const receiptNote = notes.length ? { note: notes.join("\n") } : {};
  return { payload: { ...(evidenceRecord ? { evidenceRecord } : {}), ...receiptNote, review: { id: `V${seq}`, actor: ctx.actor, target, revision: info.revision,
    verdict: p.verdict, support: p.support, checked, unchecked: p.unchecked, ...(limits ? { limits } : {}),
    ...(correction ? { correction } : {}), text, evidence: refs },
    ...completeAssignedReview(c, target, `V${seq}`, text, refs),
    ...(objection && !ownerStopping ? automaticChallenge(c, target, info, objection, refs) : {}) }, parents: refs.filter((id) => id !== evidenceRecord?.id) };
}

/**
 * A behaviour-neutral re-hash (a republish against a corrected dependency, an amended finding
 * body, a spec clarification) would otherwise drop every review of the earlier revision. The
 * reviewer carries its own latest review forward with evidence that what it checked is unchanged.
 */
/**
 * What changed between the reviewed revision and the current one, as the ledger recorded it. A
 * review carries forward only across prose: a new acceptance contract or a new claim line is a
 * different subject and needs a fresh review.
 */
function reattestBlocker(ctx: EventContext, state: CollaborationState, target: string, previousRevision: string): string | undefined {
  const events = readEvents(ctx.hordeDir, ctx.runId).filter((e) => e.outcome === "applied");
  if (target.startsWith("A")) {
    const current = state.artifacts.find((a) => a.id === target);
    const earlier = events.map((e) => e.payload.artifact as ArtifactRecord | undefined).find((a) => a?.id === target && a.hash === previousRevision);
    if (!current || !earlier) return `the reviewed revision ${previousRevision.slice(0, 12)} of ${target} is not on record`;
    if (earlier.criteria !== current.criteria) return `${target}'s criteria changed since the reviewed revision; review the new contract`;
    if ((earlier.kind ?? "runnable") !== (current.kind ?? "runnable")) return `${target}'s kind changed since the reviewed revision`;
    return undefined;
  }
  const amends = events.filter((e) => e.action === "amend").map((e) => e.payload.result as { id?: number; previousRevision?: string; titleChanged?: boolean } | undefined);
  const start = amends.findIndex((a) => a?.id === Number(target.slice(1)) && a.previousRevision === previousRevision);
  if (start === -1) return `the reviewed revision ${previousRevision.slice(0, 12)} of ${target} is not the revision an amend started from; review the current text`;
  if (amends.slice(start).some((a) => a?.id === Number(target.slice(1)) && a.titleChanged)) return `${target}'s claim line changed since the reviewed revision; review the new claim`;
  return undefined;
}

function reattestReview(c: CollaborationCommand): EventDraft {
  const { ctx, state, params: p, seq } = c;
  const target = requireParam(p.target, "target", p.action);
  if (!/^[FA]\d+$/.test(target)) throw new Error("horde: reattest targets an F# or A#");
  const info = targetInfo(ctx, state, target);
  if (info.owner === ctx.actor) throw new Error("horde: an independent review needs another member");
  if (p.revision !== info.revision) throw new Error("horde: reattest must name the current revision from inspect");
  const previous = state.reviews.findLast((r) => r.target === target && r.actor === ctx.actor && r.revision !== info.revision);
  if (!previous) throw new Error(`horde: no earlier review of ${target} by ${ctx.actor} to carry forward; record a review instead`);
  const blocker = reattestBlocker(ctx, state, target, previous.revision);
  if (blocker) throw new Error(`horde: cannot reattest: ${blocker}`);
  if (state.reviews.some((r) => r.target === target && r.actor === ctx.actor && r.revision === info.revision)) {
    throw new Error(`horde: ${ctx.actor} already reviewed ${target}@${info.revision.slice(0, 12)}`);
  }
  const refs = [...evidenceRefs(state, p.refs)];
  if (!refs.length && !p.evidenceText) throw new Error("horde: reattest needs evidence that the checked behaviour is unchanged: refs or evidenceText");
  const stale = staleEvidence(state, refs, target, info.revision);
  if (stale) throw new Error(`horde: reattest evidence must address the current revision: ${stale}`);
  const text = requireText(p.text, "reattest");
  const evidenceRecord = p.evidenceText === undefined ? undefined : {
    id: `E${seq}`, actor: ctx.actor, target, revision: info.revision, relation: "extends" as const,
    text: p.evidenceText, ...(p.artifactPath ? retainArtifact(ctx, p.artifactPath) : {}),
  };
  if (evidenceRecord) refs.push(evidenceRecord.id);
  // The correction belonged to the revision it named; the carried review does not ask for it again.
  const { correction: _settled, ...carried } = previous;
  const review = { ...carried, id: `V${seq}`, revision: info.revision, text, evidence: refs, reattests: previous.id };
  return { payload: { ...(evidenceRecord ? { evidenceRecord } : {}), review,
    ...completeAssignedReview(c, target, `V${seq}`, text, refs),
    ...(review.verdict === "refutes" ? automaticChallenge(c, target, info, text, refs) : {}) }, parents: [previous.id, ...refs.filter((id) => id !== evidenceRecord?.id)] };
}

/** The parent's assignment closes with the review id and its evidence, so the thread shows what decided it. */
function completeAssignedReview(c: CollaborationCommand, target: string, reviewId: string, text: string, refs: string[]): Record<string, unknown> {
  const assignment = openMessages(c.state).find((m) => m.sender === "parent" && m.to === c.ctx.actor && m.kind === "review-request" && m.target === target);
  return assignment ? { transition: { id: assignment.id, state: "resolved", text: `Review recorded: ${reviewId} ${text}`, revision: c.params.revision }, refs } : {};
}

function automaticChallenge(c: CollaborationCommand, target: string, info: { owner: string; revision: string }, text: string, refs: string[]): Record<string, unknown> {
  if (c.ctx.actor === info.owner || openMessages(c.state).some((m) => m.target === target && m.revision === info.revision && m.blocking)) return {};
  return { message: { id: `Q${c.seq}`, sender: c.ctx.actor, to: info.owner, kind: "challenge", target,
    revision: info.revision, text, blocking: true, evidence: refs, state: "pending",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), deliveries: {} } };
}

function decide(c: CollaborationCommand): EventDraft {
  switch (c.params.action) {
    case "message": return newMessage(c);
    case "attach": return attachEvidence(c);
    case "review": return recordReview(c);
    case "reattest": return reattestReview(c);
    case "artifact": return publishArtifact(c);
    case "resource-state": return resourceTransition(c);
    default: return transition(c);
  }
}

/** IDEAS.md shows ideas as `#22`; members copy that or write `I#22` where targets expect `I22`. */
function normalizeTargetId(id: string): string {
  const idea = /^I?#(\d+)$/.exec(id.trim());
  return idea ? `I${idea[1]}` : id;
}

function normalizeTargets(params: HordeToolParams): HordeToolParams {
  return {
    ...params,
    ...(params.target === undefined ? {} : { target: normalizeTargetId(params.target) }),
    ...(params.responseTarget === undefined ? {} : { responseTarget: normalizeTargetId(params.responseTarget) }),
    ...(params.dependsOn === undefined ? {} : { dependsOn: params.dependsOn.map(normalizeTargetId) }),
  };
}

export async function runCollaborationAction(ctx: EventContext, rawParams: HordeToolParams): Promise<{ text: string }> {
  const params = normalizeTargets(rawParams);
  ctx = { ...ctx, requestId: params.requestId ?? ctx.requestId };
  if (["inbox", "collaboration", "inspect"].includes(params.action)) {
    const state = collaborationState(ctx.hordeDir, ctx.runId);
    const message = state.messages.find((m) => m.id === params.target);
    const target = message ? responseSubject({ ctx, state, params, seq: state.seq }, message) : params.target;
    const value = params.action === "inbox" ? openMessages(state).filter((m) => m.to === ctx.actor || m.sender === ctx.actor)
      : params.action === "inspect" ? { ...inspectRecord(ctx, state, requireParam(target, "target", params.action), params.detail), ...(message ? { message } : {}) } : collaborationView(state, params);
    // Frame the peer-authored body fields so the reader treats them as data; ids, states, hashes
    // and revisions keep their own unframed fields, and the output stays valid JSON (#55).
    return { text: JSON.stringify(frameBodies(value, dataNonce())) };
  }
  const event = await transactEvent({ ...ctx, inputHash: hashText(JSON.stringify(params)) }, params.action, (events, seq) => {
    try {
      return { ...decide({ ctx, state: projectCollaboration(events), params, seq }) };
    } catch (error) {
      return { outcome: "rejected", payload: { input: params, error: error instanceof Error ? error.message : String(error) } };
    }
  });
  if (event.outcome === "rejected") throw new Error(String(event.payload.error));
  return { text: JSON.stringify({ eventId: event.eventId, ...event.payload }) };
}
