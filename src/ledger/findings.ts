import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { artifactSuccessor, collaborationState, hasUncheckedScope, latestArtifactReviews } from "./collaboration.js";
import type { ArtifactRecord, PeerMessage, ReviewRecord } from "./collaboration.js";
import { formatClock, oneLine } from "../format.js";
import { RUN_HEADING } from "./board.js";
import { registerConcern } from "./concerns.js";
import { appendEntry, hordePaths, neutralizeHeadings, requireConclusion, requireText, writeFileAtomic } from "./files.js";
import { withHordeLock } from "./lock.js";
import { bestTextMatch, factAnchors, salientTokens, stripLeadingId } from "./text-match.js";

export async function postFinding(
  hordeDir: string,
  author: string,
  text: string | undefined,
): Promise<AddFindingResult> {
  return addFinding(hordeDir, "", author, text);
}

const FINDING_HEADING = /^### (\d{2}:\d{2}:\d{2}) (\S+?)(?: \[F(\d+)\])?((?:\s+\w+=[^\s]+)*)$/;

const HEADING_NO_ID = /^(### \d{2}:\d{2}:\d{2} \S+)((?:\s+\w+=[^\s]+)*)$/;

/** How much a finding matters for the task. Domain-neutral; optional. */
export const FINDING_IMPORTANCE = ["critical", "high", "medium", "low", "info"] as const;

export const FINDING_CONFIDENCES = ["high", "medium", "low"] as const;

/**
 * How strongly a finding is supported. Domain-neutral: `reproduced` (observed
 * end-to-end), `tested` (exercised in a controlled test), `derived` (computed
 * from primary data), `sourced` (read from primary sources), `speculative`
 * (reasoned or conjectured). Legacy security-research labels still parse.
 */
export const FINDING_SUPPORT = [
  "reproduced",
  "tested",
  "derived",
  "sourced",
  "speculative",
] as const;

/** Legacy evidence classes from earlier runs, mapped to the neutral support axis. */
const LEGACY_SUPPORT_MAP: Record<string, string> = {
  "runtime-reproduced": "reproduced",
  "live-validated": "reproduced",
  "integration-tested": "tested",
  "static-harness": "derived",
  "bundle-derived": "derived",
  "source-reviewed": "sourced",
  "source-verified": "sourced",
  inferred: "speculative",
};

/** Normalize a support label, new or legacy, to the neutral vocabulary. */
function normalizeSupport(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if ((FINDING_SUPPORT as readonly string[]).includes(lower)) return lower;
  return LEGACY_SUPPORT_MAP[lower] ?? lower;
}

export interface FindingMeta {
  ideaId?: number | undefined;
  /** How much this matters for the task: critical/high/medium/low/info. Optional. */
  importance?: string | undefined;
  confidence?: string | undefined;
  /** How strongly this is supported: reproduced/tested/derived/sourced/speculative. Optional. */
  support?: string | undefined;
  /** Stable subject or issue slug. Different concerns never deduplicate or cluster. */
  concern?: string | undefined;
  /** This finding is new evidence for an existing finding, not a duplicate. */
  deltaOf?: number | undefined;
  /** This finding overturns or corrects an earlier finding. */
  supersedes?: number | undefined;
  /** One-line definition when the concern is new to CONCERNS.md. */
  concernDef?: string | undefined;
  /** Register the concern even when it resembles an existing slug. */
  concernNew?: boolean | undefined;
}

export interface FindingEntry {
  id: number;
  runId: string;
  author: string;
  /** Clock time from the heading, used to spot board posts after the last finding. */
  time?: string | undefined;
  title: string;
  body: string;
  /** True when the file carried an explicit [F#]; false for legacy entries. */
  explicitId: boolean;
  ideaId?: number | undefined;
  importance?: string | undefined;
  confidence?: string | undefined;
  support?: string | undefined;
  concern?: string | undefined;
  deltaOf?: number | undefined;
  supersedes?: number | undefined;
  /** Set when another finding in this run declared it supersedes this one. */
  supersededBy?: number | undefined;
  /** Member that independently reproduced the finding with `horde verify`. */
  verifiedBy?: string | undefined;
  /** Support level the verifier reached. */
  verifiedSupport?: string | undefined;
  /** Other members who independently filed the same finding. */
  corroborators: string[];
  /** Index of this entry's heading in the file, for in-place metadata edits. */
  headingLine: number;
}

function metaNumber(value: string): number | undefined {
  const match = /(\d+)/.exec(value);
  return match ? Number(match[1]) : undefined;
}

function parseFindingMeta(tail: string): Omit<
  FindingEntry,
  "id" | "runId" | "author" | "title" | "body" | "explicitId" | "headingLine"
> {
  const meta = {
    corroborators: [] as string[],
  } as Omit<FindingEntry, "id" | "runId" | "author" | "title" | "body" | "explicitId" | "headingLine">;
  for (const match of tail.matchAll(/(\w+)=([^\s]+)/g)) {
    const key = match[1] ?? "";
    const value = match[2] ?? "";
    if (key === "idea") meta.ideaId = metaNumber(value);
    // `imp` is current; `sev` is the legacy security label and still parses.
    else if (key === "imp" || key === "sev") meta.importance = value;
    else if (key === "conf") meta.confidence = value;
    // `sup` is current; `ev` is the legacy evidence class and still parses.
    else if (key === "sup" || key === "ev") meta.support = normalizeSupport(value);
    else if (key === "concern") meta.concern = value;
    else if (key === "delta") meta.deltaOf = metaNumber(value);
    else if (key === "supersedes") meta.supersedes = metaNumber(value);
    else if (key === "superseded") meta.supersededBy = metaNumber(value);
    else if (key === "verified") meta.verifiedBy = value;
    else if (key === "vsupport" || key === "vev") meta.verifiedSupport = normalizeSupport(value);
    else if (key === "corr") meta.corroborators = value.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return meta;
}

function stripTrailing(text: string): string {
  return text.replace(/\n+$/, "");
}

/** Parse FINDINGS.md into entries and assign tentative ids to legacy entries. */
export function parseFindings(content: string): FindingEntry[] {
  const entries: FindingEntry[] = [];
  let runId = "";
  let current: FindingEntry | undefined;
  const flush = (): void => {
    if (current) entries.push(current);
    current = undefined;
  };
  for (const [lineIndex, line] of content.split("\n").entries()) {
    const run = RUN_HEADING.exec(line);
    if (run) {
      flush();
      runId = run[1] ?? "";
      continue;
    }
    if (line.startsWith("## ")) {
      flush();
      runId = "";
      continue;
    }
    const heading = FINDING_HEADING.exec(line);
    if (heading) {
      flush();
      const meta = parseFindingMeta(heading[4] ?? "");
      current = {
        id: heading[3] ? Number(heading[3]) : 0,
        runId,
        author: heading[2] ?? "",
        time: heading[1] ?? undefined,
        title: "",
        body: "",
        explicitId: Boolean(heading[2]),
        headingLine: lineIndex,
        ...meta,
      };
      continue;
    }
    if (current) current.body += `${line}\n`;
  }
  flush();
  let next = 1;
  for (const entry of entries) if (entry.id >= next) next = entry.id + 1;
  for (const entry of entries) {
    if (entry.id === 0) entry.id = next++;
    entry.body = stripTrailing(entry.body);
    entry.title = entry.body.split("\n")[0] ?? "";
  }
  return entries;
}

/**
 * Give every legacy finding an explicit [F#] once. Without this, the pure
 * parser renumbers legacy entries above the max id on every read, so each new
 * finding jumps by the number of legacy entries.
 */
function stampFindingIds(content: string): string {
  const lines = content.split("\n");
  let next = 1;
  for (const line of lines) {
    const match = /^### \d{2}:\d{2}:\d{2} \S+ \[F(\d+)\]/.exec(line);
    if (match?.[1]) next = Math.max(next, Number(match[1]) + 1);
  }
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.startsWith("### ") || /\[F\d+\]/.test(line)) continue;
    const match = HEADING_NO_ID.exec(line);
    if (!match) continue;
    lines[i] = `${match[1]} [F${next++}]${match[2] ?? ""}`;
    changed = true;
  }
  return changed ? lines.join("\n") : content;
}

/** Stamp any legacy findings with ids. Safe to call repeatedly. */
export async function ensureFindingIds(hordeDir: string): Promise<void> {
  return withHordeLock(hordeDir, "parent", () => {
    const findingsPath = hordePaths(hordeDir).findings;
    if (fs.existsSync(findingsPath)) readStampedFindings(findingsPath);
  });
}

function findingEntry(
  author: string,
  text: string,
  id: number,
  meta: FindingMeta = {},
  now: Date = new Date(),
): string {
  let tag = ` [F${id}]`;
  if (meta.ideaId !== undefined) tag += ` idea=#${meta.ideaId}`;
  if (meta.importance) tag += ` imp=${meta.importance}`;
  if (meta.confidence) tag += ` conf=${meta.confidence}`;
  if (meta.support) tag += ` sup=${normalizeSupport(meta.support) ?? meta.support}`;
  if (meta.concern) tag += ` concern=${meta.concern}`;
  if (meta.deltaOf !== undefined) tag += ` delta=#F${meta.deltaOf}`;
  if (meta.supersedes !== undefined) tag += ` supersedes=#F${meta.supersedes}`;
  return `\n### ${formatClock(now)} ${author}${tag}\n${neutralizeNotes(neutralizeHeadings(text.trim()))}\n`;
}

/** Record another independent member on an existing finding's heading. */
function addCorroborator(content: string, entry: FindingEntry, author: string): string {
  if (entry.author === author || entry.corroborators.includes(author)) return content;
  const lines = content.split("\n");
  const line = lines[entry.headingLine];
  if (line === undefined) return content;
  const base = line.replace(/\s+corr=[^\s]+/, "");
  lines[entry.headingLine] = `${base} corr=${[...entry.corroborators, author].join(",")}`;
  return lines.join("\n");
}

/** Annotate the superseded finding's heading so the correction is visible in the file. */
function addSupersededBy(content: string, entry: FindingEntry, byId: number): string {
  if (entry.supersededBy !== undefined) return content;
  const lines = content.split("\n");
  const line = lines[entry.headingLine];
  if (line === undefined) return content;
  lines[entry.headingLine] = `${line} superseded=#F${byId}`;
  return lines.join("\n");
}

interface AddFindingResult {
  finding: FindingEntry;
  /** Same-run duplicate: refused. */
  duplicateOf?: FindingEntry;
  /** True when this duplicate already had an independent validator. */
  corroborationFull?: boolean | undefined;
  /** Match from an earlier run: advisory. */
  relatedOf?: FindingEntry | undefined;
  /** A newly registered concern resembles an existing one: advisory. */
  concernAdvisory?: string | undefined;
  /** A finding under a different concern cites the same strong entities: advisory. */
  overlapAdvisory?: string | undefined;
  /** A delta that shares no identifier or term with the finding it extends: advisory. */
  deltaAdvisory?: string | undefined;
}

/**
 * Salient words of a text with its strong entities cut out first, so two different hosts under
 * one domain (`portal.example.com`, `files.example.org`) do not count as sharing "example".
 */
function wordsOutsideAnchors(text: string): Set<string> {
  let prose = text.toLowerCase();
  for (const anchor of factAnchors(text)) prose = prose.split(anchor).join(" ");
  return salientTokens(prose);
}

/**
 * The advisory for a delta that shares nothing with its parent: no strong entity (host, path,
 * hash, id) and no salient word of the parent's claim line. A delta files under the parent's
 * concern and skips the duplicate and concern checks, so unrelated results attached this way end
 * up reported as one finding (#208). The finding is still recorded: shared wording cannot prove a
 * delta is on the same claim, but sharing nothing is worth a line while the member can refile.
 */
export function deltaAdvisoryFor(draft: FindingDraft, parent: FindingEntry | undefined): string | undefined {
  if (!parent) return undefined;
  const parentAnchors = factAnchors(parent.body);
  if ([...factAnchors(draft.body)].some((anchor) => parentAnchors.has(anchor))) return undefined;
  const claimWords = wordsOutsideAnchors(parent.title);
  if ([...wordsOutsideAnchors(draft.body)].some((word) => claimWords.has(word))) return undefined;
  return (
    `this shares no identifier or term with F${parent.id} ("${oneLine(parent.title, 100)}"). deltaOf adds evidence ` +
    `for the same claim, and the report folds a delta into its parent. If this is a different subject, refile it ` +
    `as its own finding with supersedes naming this one`
  );
}

/** Two strong entities in common is enough signal that two findings may be the same subject. */
const OVERLAP_MIN_SHARED = 2;

/**
 * Findings under a *different* concern that cite two or more of the same strong entities (host,
 * address, URL, hash, bug id, AS number, date) as the draft. Same-concern overlap is already
 * handled by duplicate detection; this catches the same subject filed under a second concern slug,
 * so the owner can extend the existing finding instead of splitting the evidence. Superseded
 * findings are skipped, most-shared first.
 */
export function overlappingFindings(
  draft: FindingDraft,
  scoped: FindingEntry[],
): Array<{ id: number; concern: string | undefined; shared: string[] }> {
  const keys = factAnchors(draft.body);
  if (keys.size < OVERLAP_MIN_SHARED) return [];
  const matches = scoped
    .filter((entry) => entry.supersededBy === undefined)
    .filter((entry) => !draft.meta.concern || entry.concern !== draft.meta.concern)
    .map((entry) => ({ id: entry.id, concern: entry.concern, shared: [...factAnchors(entry.body)].filter((k) => keys.has(k)) }))
    .filter((match) => match.shared.length >= OVERLAP_MIN_SHARED);
  return matches.sort((a, b) => b.shared.length - a.shared.length);
}

/** The advisory line for the strongest overlap, or undefined when nothing overlaps. */
export function overlapAdvisoryFor(draft: FindingDraft, scoped: FindingEntry[]): string | undefined {
  const top = overlappingFindings(draft, scoped)[0];
  if (!top) return undefined;
  const where = top.concern ? ` (concern=${top.concern})` : "";
  return `F${top.id}${where} already cites ${top.shared.slice(0, 3).join(", ")}; extend it with delta=#F${top.id} or say why this is a distinct finding`;
}

/** What a new finding is checked and filed with. */
export interface FindingDraft {
  runId: string;
  author: string;
  body: string;
  meta: FindingMeta;
}

/** Read FINDINGS.md, stamping ids onto legacy entries first so ids stay stable. */
function readStampedFindings(findingsPath: string): string {
  const content = fs.existsSync(findingsPath) ? fs.readFileSync(findingsPath, "utf-8") : "";
  const stamped = stampFindingIds(content);
  if (stamped !== content) writeFileAtomic(findingsPath, stamped);
  return stamped;
}

/**
 * Why a finding id cannot be linked from this run: it belongs to an earlier run in the same
 * directory, whose findings are closed, or it does not exist.
 */
function outOfRun(all: FindingEntry[], id: number, runId: string, field: string): Error {
  const earlier = all.find((entry) => entry.id === id);
  // A carried finding lives in another directory (the project corpus a swarm horde builds on), so it
  // is absent here rather than present-but-closed; say so instead of "does not exist" (#192).
  if (!earlier) {
    return new Error(
      `horde: finding F${id} is not a finding of run ${runId}; ${field} links findings filed in this run. ` +
        `If F${id} is carried from an earlier run or the project corpus, name it in this finding's text instead of ${field}`,
    );
  }
  return new Error(
    `horde: finding F${id} was filed in earlier run ${earlier.runId} and is closed; ${field} links findings of ` +
      `run ${runId} only. File this as a new finding without ${field} and name F${id} in its text`,
  );
}

/** A delta must extend a finding in this run, under its concern, with distinct evidence. */
function checkDelta(all: FindingEntry[], { runId, body, meta }: FindingDraft): void {
  if (meta.deltaOf === undefined) return;
  const parent = all.find((entry) => entry.runId === runId && entry.id === meta.deltaOf);
  if (!parent) throw outOfRun(all, meta.deltaOf, runId, "deltaOf");
  if (parent.concern && meta.concern !== parent.concern) {
    throw new Error(
      `horde: delta F${parent.id} has concern=${parent.concern}; use that exact concern for new evidence, ` +
        "or file a separate finding for a different entry point/root cause",
    );
  }
  // Wording overlap cannot establish whether experimental evidence is new.
  void body;
}

/** Explicit corrections may change concern when the original diagnosis was wrong. */
function checkSupersedes(all: FindingEntry[], { runId, meta }: FindingDraft): void {
  if (meta.supersedes === undefined) return;
  const corrected = all.find((entry) => entry.runId === runId && entry.id === meta.supersedes);
  if (!corrected) throw outOfRun(all, meta.supersedes, runId, "supersedes");
}

/** The F# ids a body mentions must agree with the delta/supersedes it declares. */
function checkBodyReferences(scoped: FindingEntry[], { body, meta }: FindingDraft): void {
  // Explicit relation fields are authoritative. Other findings may be relevant citations.
  const scopedIds = new Set(scoped.map((entry) => entry.id));
  // A body that calls itself a correction of F# must use supersedes, so the
  // corrected finding moves out of the live results instead of sitting beside it.
  const correction = /\b(?:correction to|corrects|supersedes|overturns)\s+#?F?(\d+)\b/i.exec(body);
  if (correction) {
    const id = Number(correction[1]);
    if (scopedIds.has(id) && meta.supersedes !== id) {
      throw new Error(
        `horde: the body calls this a correction of F${id}; file it with supersedes: ${id} ` +
          `so the corrected finding leaves the live results`,
      );
    }
  }
}

/** A same-run finding under a compatible concern that already says the same thing. */
function sameRunDuplicate(scoped: FindingEntry[], { body, meta }: FindingDraft): FindingEntry | undefined {
  const comparable = scoped.filter(
    (entry) => !meta.concern || !entry.concern || entry.concern === meta.concern,
  );
  const match = bestTextMatch(
    comparable.map((entry) => `${entry.title}\n${entry.body}`),
    body,
  );
  return match === undefined ? undefined : comparable[match.index];
}

/** Record the author as a corroborator of a duplicate, up to one independent validator. */
function corroborate(
  findingsPath: string,
  content: string,
  existing: FindingEntry,
  author: string,
): AddFindingResult {
  const corroborationFull =
    existing.author !== author && !existing.corroborators.includes(author) && existing.corroborators.length >= 1;
  const updated = corroborationFull ? content : addCorroborator(content, existing, author);
  if (updated !== content) writeFileAtomic(findingsPath, updated);
  return { finding: existing, duplicateOf: existing, corroborationFull };
}

/** Append the finding with the next id, annotating the finding it supersedes. */
function appendFinding(
  findingsPath: string,
  content: string,
  all: FindingEntry[],
  { runId, author, body, meta }: FindingDraft,
): AddFindingResult {
  const others = all.filter(
    (entry) => entry.runId !== runId && (!meta.concern || !entry.concern || entry.concern === meta.concern),
  );
  const crossMatch = bestTextMatch(
    others.map((entry) => `${entry.title}\n${entry.body}`),
    body,
  );
  const id = all.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
  if (meta.supersedes !== undefined) {
    const target = all.find((entry) => entry.runId === runId && entry.id === meta.supersedes);
    if (target) {
      const annotated = addSupersededBy(content, target, id);
      if (annotated !== content) writeFileAtomic(findingsPath, annotated);
    }
  }
  appendEntry(findingsPath, findingEntry(author, body, id, meta));
  return {
    finding: {
      id,
      runId,
      author,
      title: body.split("\n")[0] ?? "",
      body,
      explicitId: true,
      corroborators: [],
      headingLine: -1,
      ...meta,
    },
    relatedOf: crossMatch === undefined ? undefined : others[crossMatch.index],
  };
}

export async function addFinding(
  hordeDir: string,
  runId: string,
  author: string,
  text: string | undefined,
  meta: FindingMeta = {},
): Promise<AddFindingResult> {
  meta = { ...meta, support: normalizeSupport(meta.support) };
  const raw = stripLeadingId(requireConclusion(text, "finding"));
  const body = raw;
  const draft: FindingDraft = { runId, author, body, meta };
  return withHordeLock(hordeDir, author, () => {
    const findingsPath = hordePaths(hordeDir).findings;
    const content = readStampedFindings(findingsPath);
    const all = parseFindings(content);
    const scoped = all.filter((entry) => entry.runId === runId);
    checkDelta(all, draft);
    checkSupersedes(all, draft);
    checkBodyReferences(scoped, draft);
    // A delta or correction inherits an existing concern; anything else must be
    // in the glossary before it can be filed.
    let concernAdvisory: string | undefined;
    if (meta.deltaOf === undefined && meta.supersedes === undefined) {
      const usedSlugs = new Set(all.map((entry) => entry.concern).filter(Boolean) as string[]);
      concernAdvisory = registerConcern(hordeDir, usedSlugs, meta, author);
    }
    // A declared delta is new evidence, so it bypasses duplicate detection.
    const duplicate = meta.deltaOf === undefined && meta.supersedes === undefined ? sameRunDuplicate(scoped, draft) : undefined;
    if (duplicate) return corroborate(findingsPath, content, duplicate, author);
    const overlapAdvisory =
      meta.deltaOf === undefined && meta.supersedes === undefined ? overlapAdvisoryFor(draft, scoped) : undefined;
    const deltaAdvisory = meta.deltaOf === undefined ? undefined : deltaAdvisoryFor(draft, scoped.find((entry) => entry.id === meta.deltaOf));
    return { ...appendFinding(findingsPath, content, all, draft), concernAdvisory, overlapAdvisory, deltaAdvisory };
  });
}

interface VerifyFindingResult {
  finding: FindingEntry;
  /** Set when the finding already carried a verifier; nothing was written. */
  alreadyBy?: string | undefined;
}

/**
 * Record an independent reproduction on a finding's heading (`verified=` and
 * `vev=`) and append the verifier's note to its body. The reporter and its
 * corroborators cannot verify: `corr=` means "also reported", `verified=` means
 * "reproduced by someone else".
 */
interface VerifyFindingInput {
  id: number;
  /** Support level the verifier reached; legacy evidence classes are normalized. */
  support: string | undefined;
  text: string | undefined;
}

export async function verifyFinding(
  hordeDir: string,
  runId: string,
  member: string,
  { id, support: level, text }: VerifyFindingInput,
): Promise<VerifyFindingResult> {
  const note = requireText(text, "verify");
  const support = normalizeSupport(level);
  if (!support || support === "speculative" || !(FINDING_SUPPORT as readonly string[]).includes(support)) {
    throw new Error(
      `horde: verify needs the support level you reached: ${FINDING_SUPPORT.join(", ")}`,
    );
  }
  return withHordeLock(hordeDir, member, () => {
    const findingsPath = hordePaths(hordeDir).findings;
    const content = readStampedFindings(findingsPath);
    const entry = parseFindings(content).find((f) => f.runId === runId && f.id === id);
    if (!entry) {
      throw new Error(
        `horde: finding F${id} is not in run ${runId}; verify only this run's findings`,
      );
    }
    if (entry.author === member) {
      throw new Error(
        `horde: ${member} reported F${id}; the reporter cannot verify their own finding`,
      );
    }
    const lines = content.split("\n");
    if (!entry.verifiedBy) lines[entry.headingLine] = `${lines[entry.headingLine]} verified=${member} vsupport=${support}`;
    const bodyEnd = entry.headingLine + 1 + entry.body.split("\n").length;
    lines.splice(bodyEnd, 0, "", `Verified by ${member} [${support}]: ${neutralizeHeadings(note)}`);
    writeFileAtomic(findingsPath, lines.join("\n"));
    return { finding: { ...entry, verifiedBy: entry.verifiedBy ?? member, verifiedSupport: entry.verifiedSupport ?? support }, alreadyBy: entry.verifiedBy };
  });
}

interface AmendFindingInput {
  id: number;
  /** The whole replacement text: title line first, as for `finding`. Optional when only the ranking changes. */
  text: string | undefined;
  /** Why the finding changed; recorded in the body so the revision carries its own errata note. */
  note: string | undefined;
  importance?: string | undefined;
  confidence?: string | undefined;
  support?: string | undefined;
}

/** A ranking field an amend moves: its heading key, the legacy key it replaces, and both values. */
interface RankingChange {
  label: "importance" | "confidence" | "support";
  key: string;
  legacyKey?: string;
  from: string | undefined;
  to: string;
}

function rankingValue(label: string, value: string, allowed: readonly string[]): string {
  if (!allowed.includes(value)) throw new Error(`horde: amend ${label} must be one of ${allowed.join(", ")}`);
  return value;
}

/** The ranking fields the amend names with a value different from the heading's. */
function rankingChanges(entry: FindingEntry, input: AmendFindingInput): RankingChange[] {
  const changes: RankingChange[] = [];
  if (input.importance) {
    changes.push({ label: "importance", key: "imp", legacyKey: "sev", from: entry.importance, to: rankingValue("importance", input.importance.toLowerCase(), FINDING_IMPORTANCE) });
  }
  if (input.confidence) {
    changes.push({ label: "confidence", key: "conf", from: entry.confidence, to: rankingValue("confidence", input.confidence.toLowerCase(), FINDING_CONFIDENCES) });
  }
  if (input.support) {
    changes.push({ label: "support", key: "sup", legacyKey: "ev", from: entry.support, to: rankingValue("support", normalizeSupport(input.support) ?? "", FINDING_SUPPORT) });
  }
  return changes.filter((change) => change.from !== change.to);
}

/** The heading with each changed ranking field rewritten in place, or appended when it had none. */
function rankedHeading(heading: string, changes: RankingChange[]): string {
  let line = heading;
  for (const { key, legacyKey, to } of changes) {
    const field = new RegExp(`\\s(?:${[key, legacyKey].filter(Boolean).join("|")})=[^\\s]+`);
    line = field.test(line) ? line.replace(field, ` ${key}=${to}`) : `${line} ${key}=${to}`;
  }
  return line;
}

/**
 * Rewrite a finding's prose, its ranking fields, or both, in place at its current revision.
 * Evidence appends cannot fix a sentence and `supersedes` replaces whole findings, so a refuted
 * sentence stayed in FINDINGS.md at freeze; and a heading that kept `high` while the amended body
 * and its reviewers argued `medium` shipped as `[high/medium/tested]`. The subject hash changes,
 * reviews of the old revision stay pinned to it, and reviewers reattest when what they checked is
 * unchanged. Verification notes are kept.
 */
export async function amendFinding(
  hordeDir: string,
  runId: string,
  member: string,
  input: AmendFindingInput,
): Promise<{ finding: FindingEntry; previous: string; titleChanged: boolean; ranking: string[] }> {
  const { id, text, note } = input;
  const ranked = Boolean(input.importance || input.confidence || input.support);
  // A ranking-only amend keeps the prose; anything else needs the whole replacement text.
  const body = text?.trim() || !ranked ? stripLeadingId(requireText(text, "amend")).trim() : undefined;
  const reason = oneLineReason(note);
  return withHordeLock(hordeDir, member, () => {
    const findingsPath = hordePaths(hordeDir).findings;
    const content = readStampedFindings(findingsPath);
    const all = parseFindings(content);
    const entry = all.find((f) => f.runId === runId && f.id === id);
    if (!entry) throw new Error(`horde: finding F${id} is not in run ${runId}; amend only this run's findings`);
    if (entry.author !== member) throw new Error(`horde: F${id} belongs to ${entry.author}; a correction by another member is a finding with supersedes: ${id}`);
    if (entry.supersededBy !== undefined) throw new Error(`horde: F${id} was superseded by F${entry.supersededBy}; amend the successor`);
    const scoped = all.filter((f) => f.runId === runId && f.id !== id);
    if (body !== undefined) checkBodyReferences(scoped, { runId, author: member, body, meta: { supersedes: entry.supersedes, deltaOf: entry.deltaOf } });
    const changes = rankingChanges(entry, input);
    if (body === undefined && !changes.length) throw new Error(`horde: F${id} already has that ranking; nothing to amend`);
    const ranking = changes.map((change) => `${change.label} ${change.from ?? "unset"} -> ${change.to}`);
    const previous = findingRevision(entry);
    const subjectEnd = entry.body.search(/\n(?:Verified|Reviewed) by /);
    // Verification notes were written against the previous subject; they stay as history, labelled
    // as such, and the heading's legacy verified label goes so the new text reads as unreviewed.
    const notes = subjectEnd === -1 ? "" : `\n${entry.body.slice(subjectEnd)}`;
    const predate = notes ? ` (verification notes below were recorded against revision ${previous.slice(0, 12)})` : "";
    const subject = body === undefined ? (subjectEnd === -1 ? entry.body : entry.body.slice(0, subjectEnd)) : neutralizeNotes(neutralizeHeadings(body));
    const moved = ranking.length ? ` [${ranking.join("; ")}]` : "";
    const amended = `${subject}\nAmended ${formatClock(new Date())} by ${member}: ${reason}${moved}${predate}${notes}`;
    const lines = content.split("\n");
    // Corroborators and the legacy verifier confirmed the previous text; they confirm the new one again.
    const heading = (lines[entry.headingLine] ?? "").replace(/\s+(?:verified|vsupport|corr)=[^\s]+/g, "");
    lines[entry.headingLine] = rankedHeading(heading, changes);
    lines.splice(entry.headingLine + 1, entry.body.split("\n").length, ...amended.split("\n"));
    writeFileAtomic(findingsPath, lines.join("\n"));
    const title = amended.split("\n")[0] ?? "";
    const moves = Object.fromEntries(changes.map((change) => [change.label, change.to]));
    const finding = { ...entry, ...moves, body: amended, title, verifiedBy: undefined, verifiedSupport: undefined, corroborators: [] };
    return { finding, previous, titleChanged: title.trim() !== entry.title.trim(), ranking };
  });
}

function oneLineReason(note: string | undefined): string {
  const reason = (note ?? "").replace(/\s+/g, " ").trim();
  if (!reason) throw new Error("horde: amend needs note=<why the finding changed>, so the revision carries its errata");
  return reason.slice(0, 300);
}

/** Superseded findings a text still cites, each with its successor. */
export function supersededCitations(text: string, findings: FindingEntry[]): string[] {
  return findings
    .filter((finding) => finding.supersededBy !== undefined && new RegExp(`\\bF${finding.id}\\b`).test(text))
    .map((finding) => `F${finding.id} (now F${finding.supersededBy})`);
}

/**
 * The current revision of every live finding and published artifact a text cites, pinned so a
 * later amend or republish is visible.
 */
export function answerCitations(findings: FindingEntry[], text: string, artifacts: ArtifactRecord[] = []): Record<string, string> {
  const cites: Record<string, string> = {};
  for (const finding of findings) {
    if (finding.supersededBy === undefined && new RegExp(`\\bF${finding.id}\\b`).test(text)) cites[`F${finding.id}`] = findingRevision(finding);
  }
  for (const artifact of artifacts) {
    if (!artifactSuccessor(artifacts, artifact.id) && new RegExp(`\\b${artifact.id}\\b`).test(text)) cites[artifact.id] = artifact.hash;
  }
  return cites;
}

/**
 * Every live finding and published artifact an answer cites, each with the member who wrote it:
 * the finding's author or the artifact's owner. A confirmation counts for a cited item only when the
 * confirmer did not write it (#144, #189).
 */
export function answerCitationOwners(hordeDir: string, runId: string, text: string): Map<string, string> {
  const owners = new Map<string, string>();
  for (const finding of listFindingsForRun(hordeDir, runId)) {
    if (finding.supersededBy === undefined && new RegExp(`\\bF${finding.id}\\b`).test(text)) owners.set(`F${finding.id}`, finding.author);
  }
  const { artifacts } = collaborationState(hordeDir, runId);
  for (const artifact of artifacts) {
    if (!artifactSuccessor(artifacts, artifact.id) && new RegExp(`\\b${artifact.id}\\b`).test(text)) owners.set(artifact.id, artifact.owner);
  }
  return owners;
}

/**
 * Artifacts an answer names that nobody other than their own owner and the answer's proposer has
 * reviewed at the current revision. confirm-solved requires an independent current-revision review
 * of each cited artifact, so an answer cannot be validated while an artifact it rests on has been
 * seen only by the member who wrote it or the member who wrote the answer (#144).
 */
export function answerArtifactsLackingReview(hordeDir: string, runId: string, text: string, proposer: string): string[] {
  const state = collaborationState(hordeDir, runId);
  return state.artifacts
    .filter((artifact) => new RegExp(`\\b${artifact.id}\\b`).test(text))
    .filter((artifact) => artifactSuccessor(state.artifacts, artifact.id) !== undefined ||
      !latestArtifactReviews(state, artifact).some((review) => review.actor !== artifact.owner && review.actor !== proposer))
    .map((artifact) => artifact.id);
}

/**
 * Citations an answer can no longer stand on: findings and artifacts superseded since it was
 * written, findings amended and artifacts republished since the revisions it pinned. Each ships a stale reading as
 * the result.
 */
export function staleAnswerCitations(
  findings: FindingEntry[],
  text: string,
  cites: Record<string, string> = {},
  artifacts: ArtifactRecord[] = [],
): string[] {
  const stale = supersededCitations(text, findings).map((citation) => `superseded ${citation}`);
  for (const artifact of artifacts) {
    const successor = artifactSuccessor(artifacts, artifact.id);
    if (successor && new RegExp(`\\b${artifact.id}\\b`).test(text)) stale.push(`superseded ${artifact.id} (now ${successor.id})`);
  }
  for (const [target, revision] of Object.entries(cites)) {
    const finding = findings.find((entry) => `F${entry.id}` === target);
    if (finding && finding.supersededBy === undefined && findingRevision(finding) !== revision) stale.push(`amended ${target}`);
    const artifact = artifacts.find((entry) => entry.id === target);
    if (artifact && artifact.hash !== revision) stale.push(`republished ${target}`);
  }
  return stale;
}

/**
 * Live findings filed after the answer's findings mark that its text never names. An answer that
 * says "two candidates survived" stays a valid proposal while a third is filed, unless the
 * findings it does not mention are checked as well as the ones it cites. The successor of a
 * finding the text cites is left out: the stale citation already names it.
 */
export function omittedFindings(findings: FindingEntry[], text: string, mark: number | undefined): string[] {
  if (mark === undefined) return [];
  const named = (id: number | undefined): boolean => id !== undefined && new RegExp(`\\bF${id}\\b`).test(text);
  return findings
    .filter((finding) => finding.id > mark && finding.supersededBy === undefined && !named(finding.id) && !named(finding.supersedes))
    .map((finding) => `F${finding.id}`);
}

/** Why an answer can no longer stand, as a clause after "it" or "the answer"; undefined when it can. */
export function answerObjection(stale: string[], omitted: string[]): string | undefined {
  const parts = [
    stale.length ? `cites ${stale.join(", ")}` : "",
    omitted.length ? `omits ${omitted.join(", ")}, filed after the answer was first proposed (name each, or state why it is excluded)` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" and ") : undefined;
}

/** The highest F# this run has filed; 0 before its first finding. */
export function findingsHighWater(hordeDir: string, runId: string): number {
  return listFindingsForRun(hordeDir, runId).reduce((max, finding) => Math.max(max, finding.id), 0);
}

/** `answerObjection` for a proposal against this run's current ledger, extra stale citations included. */
export function answerObjectionFor(
  hordeDir: string,
  runId: string,
  answer: { text: string; cites?: Record<string, string> | undefined; findingsMark?: number | undefined },
  alsoStale: string[] = [],
): string | undefined {
  const findings = listFindingsForRun(hordeDir, runId);
  const stale = staleAnswerCitations(findings, answer.text, answer.cites, collaborationState(hordeDir, runId).artifacts);
  return answerObjection([...stale, ...alsoStale], omittedFindings(findings, answer.text, answer.findingsMark));
}

/**
 * The part of `answerObjectionFor` that withdraws a proposal: its cited evidence changed. A finding
 * filed after the proposal (an omitted later finding) is not included, because the proposer could
 * not have named it and a confirmed answer should not be discarded for it; `answerOmittedFor`
 * surfaces those separately. Undefined when the cited evidence still stands.
 */
export function answerStaleFor(
  hordeDir: string,
  runId: string,
  answer: { text: string; cites?: Record<string, string> | undefined; findingsMark?: number | undefined },
  alsoStale: string[] = [],
): string | undefined {
  const findings = listFindingsForRun(hordeDir, runId);
  const stale = staleAnswerCitations(findings, answer.text, answer.cites, collaborationState(hordeDir, runId).artifacts);
  return answerObjection([...stale, ...alsoStale], []);
}

/**
 * The cited-evidence changes behind a standing proposal, split by consequence. A `superseded`
 * finding is a real invalidation: the cited result was replaced, so the proposal must be withdrawn
 * and re-proposed. A `moved` entry (a cited finding amended, or a cited artifact republished) still
 * names live evidence; the proposal can be re-pinned to the new revision and kept pending for
 * re-validation rather than discarded (#151 item 4). Each list holds the `answerObjection` clauses.
 */
export function answerStaleChanges(
  hordeDir: string,
  runId: string,
  answer: { text: string; cites?: Record<string, string> | undefined },
): { superseded: string[]; moved: string[] } {
  const findings = listFindingsForRun(hordeDir, runId);
  const stale = staleAnswerCitations(findings, answer.text, answer.cites, collaborationState(hordeDir, runId).artifacts);
  return {
    superseded: stale.filter((entry) => entry.startsWith("superseded")),
    moved: stale.filter((entry) => !entry.startsWith("superseded")),
  };
}

/** The citations an answer's text names, pinned to the current revisions: the re-pin target. */
export function repinnedCitations(hordeDir: string, runId: string, text: string): Record<string, string> {
  return answerCitations(listFindingsForRun(hordeDir, runId), text, collaborationState(hordeDir, runId).artifacts);
}

/** Live findings filed after the answer was first proposed that its text does not name. */
export function answerOmittedFor(
  hordeDir: string,
  runId: string,
  answer: { text: string; findingsMark?: number | undefined },
): string[] {
  return omittedFindings(listFindingsForRun(hordeDir, runId), answer.text, answer.findingsMark);
}

/** A body line that reads as a verification note would move the subject boundary the revision hashes. */
function neutralizeNotes(text: string): string {
  return text.replace(/^((?:Verified|Reviewed) by )/gm, "\\$1");
}

/** The run that filed finding `id`, when it is not `runId`: an earlier run in the same directory. */
export function earlierRunOfFinding(hordeDir: string, runId: string, id: number): string | undefined {
  const findingsPath = hordePaths(hordeDir).findings;
  if (!fs.existsSync(findingsPath)) return undefined;
  const entries = parseFindings(fs.readFileSync(findingsPath, "utf-8")).filter((entry) => entry.id === id);
  return entries.some((entry) => entry.runId === runId) ? undefined : entries[0]?.runId;
}

export function listFindingsForRun(hordeDir: string, runId: string): FindingEntry[] {
  const findingsPath = hordePaths(hordeDir).findings;
  if (!fs.existsSync(findingsPath)) return [];
  return parseFindings(fs.readFileSync(findingsPath, "utf-8")).filter(
    (entry) => entry.runId === runId,
  );
}

/** Review notes are separate evidence and do not change the claim's revision. */
export function findingRevision(entry: FindingEntry): string {
  const subject = (entry.body.split(/\n(?:Verified|Reviewed) by /)[0] ?? entry.body).trimEnd();
  return createHash("sha256").update(subject).digest("hex");
}

interface FindingReviewState {
  /** Review coverage of the current revision, independent of open-request debt. */
  status: "superseded" | "unreviewed" | "limited" | "full" | "disputed" | "legacy";
  reviews: ReviewRecord[];
  /** Open blocking requests against the finding: open-request debt, separate from review coverage. An abandoned challenge does not downgrade a covered finding. */
  openRequests: number;
}

/** True when a finding has current reviews and every one of them is inconclusive. */
export function onlyInconclusive(reviews: Array<{ verdict: string }>): boolean {
  return reviews.length > 0 && reviews.every((review) => review.verdict === "inconclusive");
}

/** One review classification for reports, acceptance and pending queues. Never infer scope from prose. */
export function findingReviewState(entry: FindingEntry, reviews: ReviewRecord[] = [], messages: PeerMessage[] = []): FindingReviewState {
  const target = `F${entry.id}`;
  const current = reviews.filter((r) => r.target === target && r.revision === findingRevision(entry) && r.actor !== entry.author);
  const latest = [...new Map(current.map((r) => [r.actor, r])).values()];
  const openRequests = messages.filter((m) => m.target === target && m.blocking && m.state !== "resolved").length;
  let status: FindingReviewState["status"];
  if (entry.supersededBy !== undefined) status = "superseded";
  else if (latest.some((r) => r.verdict === "refutes")) status = "disputed";
  else if (latest.some((r) => r.verdict === "supports" && !hasUncheckedScope(r.unchecked))) status = "full";
  else if (current.length) status = "limited";
  else status = entry.verifiedBy && !reviews.some((r) => r.target === target) ? "legacy" : "unreviewed";
  return { status, reviews: current, openRequests };
}

/**
 * Earlier-revision `partially-supports` verdicts the current revision never answered. Reviews are
 * pinned to a revision, so amending any sentence of the finding drops a reviewer's earlier partial
 * verdict out of every current-revision view, including a non-reproducing arm named in its text,
 * though it refuted nothing and opened no challenge (#207). The verdict is answered once its own
 * reviewer reviews or reattests the current revision; a full-scope review settles it too, which the
 * caller checks through `findingReviewState`.
 */
export function carriedPartialReviews(entry: FindingEntry, reviews: ReviewRecord[]): ReviewRecord[] {
  const target = `F${entry.id}`;
  const revision = findingRevision(entry);
  const reviewedNow = new Set(reviews.filter((r) => r.target === target && r.revision === revision).map((r) => r.actor));
  const latestEarlier = new Map<string, ReviewRecord>();
  for (const r of reviews) {
    if (r.target === target && r.revision !== revision && r.actor !== entry.author) latestEarlier.set(r.actor, r);
  }
  return [...latestEarlier.values()].filter((r) => r.verdict === "partially-supports" && !reviewedNow.has(r.actor));
}

/** A disclosed limitation is not a request to repeat the same member's check. */
export function pendingReviewsForMember(hordeDir: string, runId: string, member: string): FindingEntry[] {
  const state = collaborationState(hordeDir, runId);
  return unverifiedFindings(hordeDir, runId).filter((finding) => finding.author !== member &&
    !state.reviews.some((r) => r.target === `F${finding.id}` && r.revision === findingRevision(finding) && r.actor === member));
}

/**
 * Findings that still await any member's current-revision review: unverified and reviewed by no
 * non-author member yet. Once other members drain the queue this empties, even if a given member
 * only reviewed superseded revisions, so the verifier claim-block gate does not fight a stale
 * queue that other members have already worked through (#142).
 */
export function findingsAwaitingReview(hordeDir: string, runId: string): FindingEntry[] {
  const state = collaborationState(hordeDir, runId);
  return unverifiedFindings(hordeDir, runId).filter((finding) =>
    !state.reviews.some((r) => r.target === `F${finding.id}` && r.revision === findingRevision(finding) && r.actor !== finding.author));
}

/** Current claims without a full independent check, including explicitly disputed ones. */
export function unverifiedFindings(hordeDir: string, runId: string): FindingEntry[] {
  const state = collaborationState(hordeDir, runId);
  return listFindingsForRun(hordeDir, runId).filter((entry) => {
    return ["unreviewed", "limited", "disputed"].includes(findingReviewState(entry, state.reviews, state.messages).status);
  });
}

/**
 * The wind-down hold's board post. `unverifiedFindings` lumps three review states together, and the
 * message must not: a finding nobody reviewed is the only one the unverified override fits, while a
 * finding whose review left in-claim gaps, or that a review refuted, has already been looked at and
 * needs a full-scope review or an answer to the challenge instead (#207).
 */
export function verificationDebtMessage(hordeDir: string, runId: string, pending: FindingEntry[]): string {
  const state = collaborationState(hordeDir, runId);
  const unreviewed: string[] = [];
  const gaps: string[] = [];
  const refuted: string[] = [];
  for (const finding of pending) {
    const { status, reviews } = findingReviewState(finding, state.reviews, state.messages);
    const latest = [...new Map(reviews.map((r) => [r.actor, r])).values()];
    if (status === "disputed") {
      refuted.push(`F${finding.id} (${latest.filter((r) => r.verdict === "refutes").map((r) => `${r.id} by ${r.actor}`).join(", ")})`);
    } else if (status === "limited") {
      const named = latest.map((r) => `${r.id} by ${r.actor} ${hasUncheckedScope(r.unchecked) ? `left unchecked: ${oneLine(r.unchecked, 80)}` : r.verdict}`);
      gaps.push(`F${finding.id} (${named.join("; ")})`);
    } else {
      unreviewed.push(`F${finding.id}`);
    }
  }
  const parts: string[] = [];
  if (unreviewed.length) parts.push(`${unreviewed.length} finding(s) have no independent review: ${unreviewed.join(", ")}.`);
  if (gaps.length) parts.push(`${gaps.length} finding(s) have a review with open in-claim gaps: ${gaps.join(", ")}. A full-scope review of the current revision that covers the gaps settles them.`);
  if (refuted.length) parts.push(`${refuted.length} finding(s) are refuted by a review: ${refuted.join(", ")}. The owner answers the open challenge, or the finding is superseded.`);
  // The override waives every pending finding, so it is offered only where there is something unreviewed to waive.
  const waived = gaps.length || refuted.length ? " (it waives every finding listed here, reviewed ones too)" : "";
  const hint = unreviewed.length
    ? ` Show the verifier the unreviewed ones; set PI_HORDE_ALLOW_UNVERIFIED=1 to accept them unverified${waived}.`
    : "";
  return `SOLVED is pending: ${parts.join(" ")}${hint}`;
}

/** Compact one-line summaries for a run, so members do not read the whole file. */
export function findingSummaries(hordeDir: string, runId: string): string {
  const entries = listFindingsForRun(hordeDir, runId);
  if (entries.length === 0) return `no findings recorded for run ${runId} yet`;
  const state = collaborationState(hordeDir, runId);
  return entries
    .map((entry) => {
      const parts = [entry.importance, entry.confidence, entry.support].filter(Boolean);
      const meta = parts.length > 0 ? ` [${parts.join("/")}]` : "";
      const idea = entry.ideaId !== undefined ? ` (idea #${entry.ideaId})` : "";
      const concern = entry.concern ? ` concern=${entry.concern}` : "";
      const delta = entry.deltaOf !== undefined ? ` delta of F${entry.deltaOf}` : "";
      const supersedes = entry.supersedes !== undefined ? ` supersedes F${entry.supersedes}` : "";
      const supersededBy = entry.supersededBy !== undefined ? ` superseded by F${entry.supersededBy}` : "";
      const corr = entry.corroborators.length > 0 ? ` +${entry.corroborators.join(",")}` : "";
      const check = findingReviewState(entry, state.reviews, state.messages);
      const verified = check.status === "legacy" ? ` verified by ${entry.verifiedBy} (legacy label)` : "";
      const scoped = ` review=${check.status}` + (check.reviews.length ? ` scoped reviews: ${check.reviews.map((r) => `${r.id} ${r.actor} ${r.verdict}/${r.support}${hasUncheckedScope(r.unchecked) ? " (limited)" : ""}`).join(", ")}; inspect collaboration for remaining gaps` : "");
      return (
        `F${entry.id}${meta} ${entry.title}${idea}${concern}${delta}${supersedes}` +
        `${supersededBy}${corr}${verified}${scoped}`
      );
    })
    .join("\n");
}

const IMPORTANCE_RANK: Record<string, number> = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };

const CONFIDENCE_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };

const SUPPORT_RANK: Record<string, number> = {
  reproduced: 5,
  tested: 4,
  derived: 3,
  sourced: 2,
  speculative: 1,
};

export function findingSupportRank(entry: FindingEntry): number {
  return SUPPORT_RANK[normalizeSupport(entry.support) ?? ""] ?? 0;
}

export function findingImportanceRank(entry: FindingEntry): number {
  return IMPORTANCE_RANK[(entry.importance ?? "").toLowerCase()] ?? 0;
}

export function findingConfidenceRank(entry: FindingEntry): number {
  return CONFIDENCE_RANK[(entry.confidence ?? "").toLowerCase()] ?? 0;
}
