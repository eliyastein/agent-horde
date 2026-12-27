import * as fs from "node:fs";
import * as path from "node:path";
import { lateBoardPosts, listBoard } from "./ledger/board.js";
import { clusterFindings } from "./ledger/clusters.js";
import { loadCollaborationReport } from "./collaboration-report.js";
import { citedDataFiles, FILE_EXT, fileNamedUnder } from "./citation-paths.js";

export { citedDataFiles };
import { collaborationState } from "./ledger/collaboration.js";
import type { ArtifactRecord, CollaborationState } from "./ledger/collaboration.js";
import { findingReviewState, findingRevision } from "./ledger/findings.js";
import type { FindingEntry } from "./ledger/findings.js";
import { listResources, readRunResources } from "./ledger/resources.js";
import type { ResourceEntry } from "./ledger/resources.js";
import type { HordeRun } from "./run/types.js";

/** Stable run-artifact references which must be registered as a shared resource. */
function artifactReferences(text: string): string[] {
  return [...text.matchAll(/(?:\.tmp\/horde\/[^\s`)'"]+|\.horde\/runs\/[^\s`)'"]+)/g)]
    .map((match) => (match[0] ?? "").replace(/[.,;:]+$/, ""));
}

/**
 * True when a cited file cannot be resolved to an existing file on disk. Paths
 * are tried against the repo root, the horde directory (where `runs/<id>/...`
 * references resolve, in a single run and in a swarm horde alike), the run
 * directory, its artifacts directory, and the directory of the citing file; a
 * path without a file extension may name a directory. Because generated artifacts
 * usually cite retained files by a relative name, and a deliverable cites the reviewed project's
 * own files by bare name, a basename match in this run's tree or in the project tree
 * also counts, which keeps the warning precise instead of noisy.
 */
function citedFileMissing(run: HordeRun, ref: string, baseDir?: string): boolean {
  const roots = [run.cwd, run.hordeDir, run.runDir, path.join(run.runDir, "artifacts")];
  if (baseDir) roots.push(baseDir);
  const mustBeFile = FILE_EXT.test(ref);
  for (const root of roots) {
    try {
      const stat = fs.statSync(path.resolve(root, ref));
      if (mustBeFile ? stat.isFile() : stat.isFile() || stat.isDirectory()) return false;
    } catch {
      // Try the next root.
    }
  }
  const base = ref.replace(/^\.\//, "").split("/").pop() ?? ref;
  return !fileNamedUnder(run.runDir, base) && !fileNamedUnder(run.cwd, base);
}

/**
 * The paths a cited artifact reference names. A shell brace list (`dir/{a.ts,b.html}`) names one
 * file per item, so each is checked on its own rather than the literal braces. A reference with any
 * other brace form (a range, nesting) is shorthand, not a path, and names nothing to check.
 */
export function artifactRefPaths(ref: string): string[] {
  if (!/[{}]/.test(ref)) return [ref];
  const list = /^([^{}]*)\{([^{}]*,[^{}]*)\}([^{}]*)$/.exec(ref);
  if (!list) return [];
  const [, head = "", items = "", tail = ""] = list;
  return items.split(",").map((item) => item.trim()).filter(Boolean).map((item) => `${head}${item}${tail}`);
}

/** A finding body without the `Amended HH:MM:SS by member-N: reason` lines its amendments appended. */
export function withoutAmendNotes(body: string): string {
  return body.split("\n").filter((line) => !/^Amended \d{2}:\d{2}:\d{2} by \S+: /.test(line)).join("\n");
}

export function resourceCitations(text: string): number[] {
  // Exclude run ids embedded in paths such as .horde/runs/R1/artifacts/poc.py.
  return [...text.matchAll(/(?<![/A-Za-z0-9_-])R(\d+)\b/g)].map((match) => Number(match[1]));
}

export function validateFindingResourceCitations(
  hordeDir: string,
  runId: string | undefined,
  text: string,
): void {
  if (artifactReferences(text).length === 0) return;
  const cited = resourceCitations(text);
  if (cited.length === 0) {
    const artifacts = runId ? collaborationState(hordeDir, runId).artifacts : [];
    const published = artifacts.filter((a) => new RegExp(`\\b${a.id}\\b`).test(text));
    if (published.length && artifactReferences(text).every((ref) => published.some((a) => ref.endsWith(a.path)))) return;
    throw new Error("horde: a finding that cites a run artifact must cite its registered resource R# or published artifact A# covering that path");
  }
  const known = new Set(listResources(hordeDir).map((resource) => resource.id));
  const missing = cited.find((id) => !known.has(id));
  if (missing !== undefined) throw new Error(`horde: finding cites unknown resource R${missing}`);
  if (runId) {
    const touched = new Set(readRunResources(path.join(hordeDir, "runs", runId)));
    const stale = cited.find((id) => !touched.has(id));
    if (stale !== undefined) throw new Error(`horde: resource R${stale} was not claimed or reused in this run`);
  }
}

/**
 * The project `.horde` a swarm horde builds on, read from the horde directory's own location
 * (`<project>/.horde/swarms/<id>/h<N>`); undefined for a plain run, whose horde directory is the
 * project `.horde` itself.
 */
export function projectCorpusDir(hordeDir: string): string | undefined {
  const swarmDir = path.dirname(hordeDir);
  const swarmsDir = path.dirname(swarmDir);
  if (!/^h\d+$/.test(path.basename(hordeDir)) || path.basename(swarmsDir) !== "swarms") return undefined;
  return path.dirname(swarmsDir);
}

/**
 * Resource ids cited in `text` that neither this horde's registry nor the project corpus it builds
 * on defines. A carried resource is a legitimate citation (#193). A sibling horde's registry does
 * not count: its ids are numbered separately, members are told to cite a sibling resource by path,
 * and the report-time checks resolve an R# against this horde alone.
 */
export function undefinedResourceCitations(hordeDir: string, text: string): number[] {
  const cited = [...new Set(resourceCitations(text))];
  if (cited.length === 0) return [];
  const corpus = projectCorpusDir(hordeDir);
  const known = new Set<number>();
  for (const dir of [hordeDir, ...(corpus ? [corpus] : [])]) {
    for (const resource of listResources(dir)) known.add(resource.id);
  }
  return cited.filter((id) => !known.has(id));
}

/**
 * Resource ids a citation may name: the ones this run touched, unioned with every resource in the
 * registry. A resource carried from an earlier run is cited by id without being touched again, so
 * resolving a citation against the touched subset alone reports a present resource as missing (#172
 * sibling). The registry is a superset of the touched set when the run dir is known; the passed
 * subset is the fallback for a caller with no registry (a unit fixture).
 */
function knownResourceIds(run: HordeRun, resources: ResourceEntry[]): Set<number> {
  const ids = new Set(resources.map((resource) => resource.id));
  if (run.hordeDir) for (const resource of listResources(run.hordeDir)) ids.add(resource.id);
  return ids;
}

export function reportConsistencyWarnings(
  run: HordeRun,
  findings: FindingEntry[],
  clusters: ReturnType<typeof clusterFindings>,
  resources: ResourceEntry[],
): string[] {
  const warnings = new Set<string>();
  const resourceIds = knownResourceIds(run, resources);
  for (const finding of findings) {
    if (!finding.concern) warnings.add(`F${finding.id} has no concern metadata; cluster placement is heuristic`);
    if (!finding.support) warnings.add(`F${finding.id} has no support label`);
    const refs = artifactReferences(finding.body);
    // An amendment note quotes what it removed ("Remove unregistered R139 token"), so only the
    // finding's own text is scanned for resource ids (#232).
    const cited = resourceCitations(withoutAmendNotes(finding.body));
    if (refs.length > 0 && cited.length === 0) {
      try { validateFindingResourceCitations(run.hordeDir, run.id, finding.body); }
      catch { warnings.add(`F${finding.id} cites an artifact without an R# resource or matching published A#`); }
    }
    for (const ref of refs) {
      // An unexpanded placeholder such as .horde/runs/$RUN/... is a member typo,
      // not a real path; existence-checking it only produces noise.
      if (ref.includes("$")) continue;
      for (const file of artifactRefPaths(ref)) {
        if (!fs.existsSync(path.resolve(run.cwd, file))) warnings.add(`F${finding.id} artifact path is missing: ${file}`);
      }
    }
    for (const id of cited) if (!resourceIds.has(id)) warnings.add(`F${finding.id} cites missing resource R${id}`);
  }
  for (const cluster of clusters) {
    const concerns = new Set(cluster.findings.map((finding) => finding.concern).filter(Boolean));
    if (concerns.size > 1) {
      warnings.add(
        `cluster F${cluster.representative.id} mixes concerns: ${[...concerns].join(", ")}`,
      );
    }
  }
  for (const resource of resources) {
    for (const ref of citedDataFiles(resource.note ?? "")) {
      if (citedFileMissing(run, ref, run.hordeDir))
        warnings.add(`resource R${resource.id} cites a path that does not exist: ${ref}`);
    }
  }
  // A verifier that also built or reused the evidence it verified is not fully
  // independent. Flag the overlap so the verify note can disclose it.
  for (const finding of findings) {
    if (!finding.verifiedBy) continue;
    for (const id of resourceCitations(finding.body)) {
      const resource = resources.find((entry) => entry.id === id);
      if (!resource) continue;
      if (resource.owner === finding.verifiedBy || resource.reusers.includes(finding.verifiedBy)) {
        warnings.add(
          `F${finding.id} was verified by ${finding.verifiedBy}, who also owns or reused R${id} "${resource.name}" cited by the finding; disclose the overlap`,
        );
      }
    }
  }
  // A board post after the last finding that introduces an unrecorded result is preserved in the
  // report but not in the finding ledger the next session reads. Flag only that: a post that cites
  // any ledger record (V/Q/E/F/T/A/I/R# or an idea #n) or is a solve-lifecycle note is narration of
  // recorded work, not an orphaned result (#94 item 6; the suppression is #117).
  for (const post of lateBoardPosts(run.hordeDir, run.id, findings)) {
    if (RECORD_REFERENCE.test(post.text) || SOLVE_LIFECYCLE_NOTE.test(post.text)) continue;
    warnings.add(
      `board post by ${post.author} after the last finding is in the report but not the finding ledger; convert it to a finding or disregard it`,
    );
  }
  for (const post of listBoard(run.hordeDir)) {
    if (post.runId !== run.id || !/^(?:member-\d+|sauron)$/.test(post.author)) continue;
    if (CODE_COVERAGE_CLAIM.test(post.text)) {
      warnings.add(
        `board post by ${post.author} claims complete coverage; coverage is derived at finalize, so treat the claim as unverified prose, not a settled count`,
      );
    }
  }
  return [...warnings];
}

/** A member board post asserting its own review coverage is complete; the report derives coverage itself. */
const CODE_COVERAGE_CLAIM =
  /\b(?:final|complete|full)\s+coverage\b|\b(?:every|all)\s+findings?\s+(?:reviewed|covered|verified)\b/i;

/**
 * A late post that cites any ledger record - a review/challenge/evidence/finding/fact/artifact/idea
 * or resource (V/Q/E/F/T/A/I/R#), or an idea by its `#n` shorthand - is narration of recorded work,
 * not an orphaned result. The warning fires only on a late post with no such reference at all.
 */
const RECORD_REFERENCE = /\b[VQEFTAIR]\d+\b|#\d+\b/;

/** The generated board text for a solve, confirmation, or contest: lifecycle coordination, not a result. */
const SOLVE_LIFECYCLE_NOTE = /^(?:SOLVED proposed by |(?:also )?validated SOLVED:|contested SOLVED:)/;

/** Flag F#/T# ids that a generated artifact cites but that do not exist in the ledger. */
export function ledgerCitationWarnings(
  label: string,
  text: string,
  findingIds: Set<number>,
  factIds: Set<number>,
): string[] {
  const warnings: string[] = [];
  for (const match of text.matchAll(/\bF(\d+)\b/g)) {
    const id = Number(match[1]);
    if (!findingIds.has(id)) warnings.push(`${label} cites unknown finding F${id}`);
  }
  for (const match of text.matchAll(/\bT(\d+)\b/g)) {
    const id = Number(match[1]);
    if (!factIds.has(id)) warnings.push(`${label} cites unknown fact T${id}`);
  }
  return [...new Set(warnings)];
}

/** The acceptance vocabulary for a finding nobody reviewed at its current revision. */
const UNREVIEWED_LABEL = /unverified|unreviewed|no (?:independent|current-revision) review|not (?:independently )?reviewed/i;

/** The acceptance vocabulary for an artifact ACCEPTANCE.md excludes from recommended outputs. */
const UNACCEPTED_LABEL = /not (?:yet )?accepted|unaccepted|pending|unreviewed|not (?:independently )?reviewed|excluded|superseded/i;

/** A claim that a runnable step was not executed, or that there is no proof it was. */
const NEGATIVE_EXECUTION_CLAIM = [
  /\b(?:never|not|has(?:\s+not| ?n't)|have(?:\s+not| ?n't)|was(?:\s+not| ?n't)|were(?:\s+not| ?n't)|is(?:\s+not| ?n't)|are(?:\s+not| ?n't))\b[^.!?\n]{0,40}\b(?:executed|execution|run|ran|invoked|attempted)\b/i,
  /\bno\b[^.!?\n]{0,40}\b(?:proof|evidence|record)\b[^.!?\n]{0,40}\b(?:executed|execution|run|ran|invoked|attempted)\b/i,
  /\bno\b[^.!?\n]{0,20}\bseed\s+proof\b/i,
];

/** An explicit label that a step was deliberately not attempted, not asserted as a defect. */
const NOT_ATTEMPTED_LABEL = /\bnot attempted\b|\bno attempt (?:was )?made\b|\bdid ?n(?:ot|'t) attempt\b/i;

/**
 * An environment block: the step could not run because a prerequisite was absent (a missing
 * binary, dependency or runtime, or a `command not found`). That is an infrastructure note, not an
 * un-executed-from-absence defect, so it clears the negative-execution claim like a deliberate
 * "not attempted" label does (#127).
 */
const ENV_BLOCKED_LABEL =
  /\bcommand not found\b|\benv[- ]blocked\b|\bnot installed\b|\b(?:dependenc(?:y|ies)|prerequisites?|binar(?:y|ies)|runtime|toolchain)\b[^.!?\n]{0,40}\b(?:absent|missing|unavailable|not installed)\b|\b(?:absent|missing|unavailable)\b[^.!?\n]{0,40}\b(?:dependenc(?:y|ies)|prerequisites?|binar(?:y|ies)|runtime|toolchain|command)\b/i;

/** A recorded attempt: an exit or return status names a real invocation the claim can stand on. */
const ATTEMPT_RECORD = /\bexit(?:ed)?(?:\s+(?:with\s+)?(?:status|code))?\s+\d+\b|\bexit\s+(?:status|code)\b|\breturn(?:ed)?\s+(?:code\s+)?\d+\b/i;

/**
 * A deliverable must not report a runnable step as un-executed from the mere absence of a record.
 * A negative execution claim carries either a recorded attempt (command and exit status) or an
 * explicit "not attempted" label in its own paragraph; an unsupported negative treats the absence
 * of a record as proof of non-execution, a different and false claim, and is flagged (#125).
 */
function executionClaimWarnings(label: string, text: string): string[] {
  const claims = (paragraph: string) => NEGATIVE_EXECUTION_CLAIM.some((pattern) => pattern.test(paragraph));
  const unsupported = text
    .split(/\n\s*\n/)
    .some((paragraph) => claims(paragraph) && !NOT_ATTEMPTED_LABEL.test(paragraph) && !ENV_BLOCKED_LABEL.test(paragraph) && !ATTEMPT_RECORD.test(paragraph));
  return unsupported
    ? [`${label} asserts a step was not executed with no recorded attempt (a command and its exit status) and no "not attempted" label; absence of a record is not proof of non-execution`]
    : [];
}

/**
 * True when the text cites the target (F# or A#) and no citing paragraph carries the label. One
 * label at the top of a document cannot cover every later citation; a label next to any citation
 * can.
 */
function citedWithoutLabel(text: string, target: string, label: RegExp): boolean {
  const cite = new RegExp(`\\b${target}\\b`);
  const citing = text.split(/\n\s*\n/).filter((paragraph) => cite.test(paragraph));
  return citing.length > 0 && !citing.some((paragraph) => label.test(paragraph));
}

/** A sentence ends at `.`, `!` or `?`, possibly inside closing emphasis or brackets, before a capitalised start. */
const SENTENCE_BREAK = /(?<=[.!?][*_)\]"']*)\s+(?=[A-Z"'([*_`])/;

/**
 * The units a review citation is judged in: sentences, except that each list item and table row
 * stands alone. A bullet that cites reviews as the source of a limitation does not claim them as
 * support for a finding named two bullets up, and a sentence that cites a document's review does
 * not claim it for the finding named in the sentence before.
 */
function citationUnits(text: string): string[] {
  return text.split(/\n\s*\n/).flatMap((paragraph) => (/^\s*(?:[-*]|\d+\.|\|)\s/m.test(paragraph) ? paragraph.split("\n") : paragraph.split(SENTENCE_BREAK)));
}

/**
 * A V# cited next to an F# or A# must review that target at its current revision. A review of the
 * finding it superseded, of an artifact that merely depends on it, or of an earlier revision of
 * the finding or the artifact is not support for the claim it sits next to. A V# with no review
 * record is left alone: "V8" in prose is an engine, not a citation.
 */
/** A citation that is objectively wrong, with the token to strike and the label-less reason. */
export interface CitationIssue {
  token: string;
  message: string;
}

function reviewCitationIssues(
  text: string,
  findings: FindingEntry[],
  { reviews, artifacts }: Pick<CollaborationState, "reviews" | "artifacts">,
): CitationIssue[] {
  const issues: CitationIssue[] = [];
  for (const paragraph of citationUnits(text)) {
    const citedFindings = [...new Set([...paragraph.matchAll(/\bF(\d+)\b/g)].map((match) => `F${match[1]}`))];
    const targets = new Set([...citedFindings, ...[...paragraph.matchAll(/\bA(\d+)\b/g)].map((match) => `A${match[1]}`)]);
    if (targets.size === 0) continue;
    // The message names the findings when there are any, as it did before artifacts were checked alone.
    const cited = citedFindings.length ? citedFindings : [...targets];
    for (const match of paragraph.matchAll(/\bV(\d+)\b/g)) {
      const id = `V${match[1]}`;
      const review = reviews.find((entry) => entry.id === id);
      if (!review) continue;
      if (!targets.has(review.target)) {
        issues.push({ token: id, message: `cites ${id} next to ${cited.join(", ")}, but ${id} reviews ${review.target}` });
        continue;
      }
      const finding = findings.find((entry) => `F${entry.id}` === review.target);
      const artifact = artifacts.find((entry) => entry.id === review.target);
      if ((finding && review.revision !== findingRevision(finding)) || (artifact && review.revision !== artifact.hash)) {
        issues.push({ token: id, message: `cites ${id} for ${review.target}, but it reviewed an earlier revision; the current revision has no such review` });
      }
    }
  }
  return issues;
}

function reviewCitationWarnings(
  label: string,
  text: string,
  findings: FindingEntry[],
  state: Pick<CollaborationState, "reviews" | "artifacts">,
): string[] {
  return reviewCitationIssues(text, findings, state).map((issue) => `${label} ${issue.message}`);
}

export function generatedArtifactWarnings(
  run: HordeRun,
  label: string,
  text: string,
  resources: ResourceEntry[],
  findings: FindingEntry[] = [],
): string[] {
  const warnings: string[] = [];
  const known = knownResourceIds(run, resources);
  for (const id of resourceCitations(text)) {
    if (!known.has(id)) warnings.push(`${label} cites missing resource R${id}`);
  }
  for (const ref of citedDataFiles(text)) {
    if (citedFileMissing(run, ref, run.runDir)) warnings.push(`${label} cites a path that does not exist: ${ref}`);
  }
  // A generated deliverable must not present an unreproduced finding as settled.
  const report = run.hordeDir && run.id ? loadCollaborationReport(run.hordeDir, run.id) : undefined;
  const state = report?.state ?? { reviews: [], messages: [], artifacts: [] as ArtifactRecord[] };
  const checks = findings.map((f) => ({ ...f, check: findingReviewState(f, state.reviews, state.messages) }));
  const unverified = checks.filter((f) => f.check.status === "unreviewed");
  for (const status of ["limited", "disputed"]) {
    const cited = checks.filter((f) => f.check.status === status && new RegExp(`\\bF${f.id}\\b`).test(text));
    if (cited.length) warnings.push(`${label} cites ${status === "limited" ? "scope-limited reviews" : "disputed findings"} (${cited.map((f) => `F${f.id}`).join(", ")}); consult the exact checked/unchecked scope and unresolved challenges in COLLABORATION.md`);
  }
  const unlabeled = unverified.filter((finding) => citedWithoutLabel(text, `F${finding.id}`, UNREVIEWED_LABEL));
  if (unlabeled.length > 0) {
    warnings.push(
      `${label} cites findings with no independent review (${unlabeled.map((finding) => `F${finding.id}`).join(", ")}) ` +
        "without saying so in the citing paragraph",
    );
  }
  // Nor a pending document or harness as accepted output: the acceptance already excludes it.
  const unaccepted = state.artifacts.filter((artifact) =>
    !report?.acceptedArtifacts.includes(artifact.id) && citedWithoutLabel(text, artifact.id, UNACCEPTED_LABEL));
  if (unaccepted.length > 0) {
    warnings.push(
      `${label} cites artifacts ACCEPTANCE.md does not accept (${unaccepted.map((artifact) => artifact.id).join(", ")}) ` +
        "without saying so in the citing paragraph",
    );
  }
  // A run whose findings are all read or derived executed nothing, so a deliverable saying so
  // states the method; the check is for runs where something was run (#232).
  const executed = findings.length === 0 || findings.some((finding) => finding.support === "tested" || finding.support === "reproduced");
  if (executed) warnings.push(...executionClaimWarnings(label, text));
  warnings.push(...reviewCitationWarnings(label, text, findings, state));
  return [...new Set(warnings)];
}

const REGEX_META = /[.*+?^${}()|[\]\\]/g;
function escapeRegExp(value: string): string {
  return value.replace(REGEX_META, "\\$&");
}

/**
 * Citations in a generated artifact that are objectively wrong, not merely weak: a missing
 * resource, a path that does not exist, or a V# whose review is of a different target or an
 * earlier revision. These are struck from the deliverable rather than carried as an advisory.
 */
export function blockingCitations(
  run: HordeRun,
  text: string,
  resources: ResourceEntry[],
  findings: FindingEntry[] = [],
): CitationIssue[] {
  const issues: CitationIssue[] = [];
  const known = knownResourceIds(run, resources);
  for (const id of resourceCitations(text)) {
    if (!known.has(id)) issues.push({ token: `R${id}`, message: `cites missing resource R${id}` });
  }
  for (const ref of citedDataFiles(text)) {
    if (citedFileMissing(run, ref, run.runDir)) issues.push({ token: ref, message: `cites a path that does not exist: ${ref}` });
  }
  const report = run.hordeDir && run.id ? loadCollaborationReport(run.hordeDir, run.id) : undefined;
  const state = report?.state ?? { reviews: [], messages: [], artifacts: [] as ArtifactRecord[] };
  issues.push(...reviewCitationIssues(text, findings, state));
  return [...new Map(issues.map((issue) => [`${issue.token}|${issue.message}`, issue])).values()];
}

/** A citation that opens a clause: at the start of a line, or after a list, cell or bracket delimiter. */
const CLAUSE_START = "(?<=(?:^|[|(:,;])[ \\t]*)";

/**
 * Remove each offending citation token from generated prose. Where the token stands alone it goes
 * with the punctuation that only served it: its own parentheses, a table cell, the separator
 * joining it to a neighbouring citation, or the space before the word it labelled. Where it is
 * part of a sentence ("confirmed by V12."), removing it would break the sentence, so a neutral
 * marker with no id or path takes its place. The marker alone left holes like "Full;
 * [citation removed] tested" in the operator's deliverable (#174); the section finalize appends
 * lists what was struck either way.
 */
export function stripCitations(text: string, tokens: string[]): { text: string; removed: string[] } {
  let out = text;
  const removed: string[] = [];
  for (const token of new Set(tokens)) {
    const t = /^[VR]\d+$/.test(token) ? `\\b${token}\\b` : escapeRegExp(token);
    const standalone = [
      new RegExp(`[ \\t]*\\(\\s*${t}\\s*\\)`, "gm"),
      new RegExp(`(?<=\\|[ \\t]*)${t}(?=[ \\t]*\\|)`, "gm"),
      new RegExp(`${CLAUSE_START}${t}\\s*(?:[,;/]|\\band\\b|\\bor\\b)\\s*`, "gm"),
      new RegExp(`\\s*(?:[,;/]|\\band\\b|\\bor\\b)\\s*${t}(?=\\s*(?:[,;.)|\\]]|$))`, "gm"),
      new RegExp(`${CLAUSE_START}${t}[ \\t]+(?=\\w)`, "gm"),
    ];
    let replaced = out;
    for (const pattern of standalone) replaced = replaced.replace(pattern, "");
    replaced = replaced.replace(new RegExp(t, "g"), "[citation removed]");
    if (replaced !== out) {
      removed.push(token);
      out = replaced;
    }
  }
  return { text: out, removed };
}

/**
 * The blocking citations whose token is safe to excise from prose: an unambiguous id (V#, R#). A
 * path is excluded because a cited filename is as often a topical reference to an external file
 * (`ads.txt`, `sellers.json`) as a claim that a local artifact exists; striking it corrupts the
 * sentence, so a bad path is surfaced as an advisory rather than removed.
 */
export function strippableCitations(issues: CitationIssue[]): CitationIssue[] {
  return issues.filter((issue) => /^[VR]\d+$/.test(issue.token));
}

/**
 * Non-owner members whose findings, evidence, reviews or leases name a resource. A member that
 * works in a shared lab rarely re-runs `horde resource`, so explicit reclaims alone undercount reuse.
 */
export function resourceCitingMembers(
  resources: ResourceEntry[],
  findings: FindingEntry[],
  state: Pick<CollaborationState, "evidence" | "reviews" | "resources">,
): Map<number, string[]> {
  const texts: Array<{ member: string; text: string }> = [
    ...findings.map((finding) => ({ member: finding.author, text: finding.body })),
    ...state.evidence.map((record) => ({ member: record.actor, text: record.text })),
    ...state.reviews.map((review) => ({ member: review.actor, text: `${review.checked} ${review.text}` })),
  ];
  const out = new Map<number, string[]>();
  for (const resource of resources) {
    const members = new Set<string>();
    for (const { member, text } of texts) {
      if (member !== resource.owner && resourceCitations(text).includes(resource.id)) members.add(member);
    }
    for (const contract of state.resources) {
      if (contract.target === `R${resource.id}` && contract.owner !== resource.owner) members.add(contract.owner);
    }
    out.set(resource.id, [...members].sort());
  }
  return out;
}
