import * as fs from "node:fs";
import * as path from "node:path";
import { lateBoardPosts, listBoard } from "./ledger/board.js";
import { clusterFindings } from "./ledger/clusters.js";
import { loadCollaborationReport } from "./collaboration-report.js";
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

/** File extensions that make a token a plausible path rather than prose. */
const FILE_EXT =
  /[\w-]+\.(?:tsv|csv|json|jsonl|ndjson|md|txt|log|ya?ml|xml|html?|pdf|png|jpe?g|gif|svg|db|sqlite|pcap|har|py|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|go|rs|c|h|cc|cpp|java|rb|php|lua|r|jl|pl|toml|ini|cfg|conf|env|lock|zip|tar|gz)$/i;

/**
 * Data-file extensions a member writes and cites by name. A bare filename or a
 * non-rooted path is existence-checked only with one of these, so the target
 * site's source (a `.php`/`.js` path the finding discusses) is not flagged as a
 * missing local artifact. Source artifacts a member does write are cited under a
 * run root and caught by that branch regardless of extension.
 */
const DATA_EXT =
  /\.(?:tsv|csv|json|jsonl|ndjson|md|txt|out|log|ya?ml|xml|har|pcap|db|sqlite|pdf|png|jpe?g|gif|svg)$/i;

/** Path roots that are worth checking even without a file extension. */
const RUN_ROOT = /^(?:\.horde|\.tmp|runs|artifacts)(?:[/-]|$)/;

/**
 * A path with a date or placeholder slot (`logs/gate-YYYY-MM-DD.jsonl`, `out/<id>.json`,
 * `%Y%m%d.log`) names a pattern the code writes, not one file that must exist.
 */
const PATH_TEMPLATE = /(?:^|[^A-Za-z])(?:YYYY|YYYYMMDD|yyyy|yyyymmdd)(?:[^A-Za-z]|$)|<[^<>]+>|%[YmdHMS]/;

/**
 * An angle-bracket slot (`<handles.txt>`) and the command after `Usage:` name arguments a script
 * takes, not files anyone claims to have written. The command runs to the end of its backtick
 * span, or to the end of the line when it is not quoted.
 */
const ARGUMENT_SLOT = /<[^<>\n]+>/g;
const USAGE_LINE = /\busage:\s*(?:`[^`\n]*`|[^\n]*)/gi;

/** Host-anchored references such as docs.example.com/page are URLs, not local paths. */
const HOST_PATH = /^(?:[a-z0-9-]+\.)+[a-z]{2,}\//i;

/**
 * File paths and bare data-file names cited in prose, for the finalize existence
 * check. Broader than `artifactReferences` (which gates finding citations to the
 * two run roots): this also catches relative paths and bare filenames like
 * `indicators.tsv`, so a cited file that was never written is flagged.
 *
 * Deliberately conservative about what counts as a path. A token qualifies only
 * when it carries a file extension or starts at a known run root. Prose slashes
 * (`AND/OR`, `input/output`, `tokens/second`), ratios (`2/3`), host paths
 * (`docs.example.com/x`), and `owner/repo` slugs are skipped, because they made
 * the warning block mostly false positives.
 */
export function citedDataFiles(source: string): string[] {
  const text = source.replace(USAGE_LINE, " ").replace(ARGUMENT_SLOT, " ");
  const out = new Set<string>();
  const consider = (raw: string, followedBy = ""): void => {
    // A brace expansion (`member-{1..6}/`) or a shell variable (`$RUN`) is not a
    // literal file to existence-check; the match is a truncated glob prefix.
    if (followedBy.startsWith("{")) return;
    const ref = raw.replace(/[.,;:]+$/, "").replace(/^\.\//, "");
    if (ref === "") return;
    if (ref.startsWith("/") || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) return;
    if (/[{}*$]/.test(ref)) return;
    if (PATH_TEMPLATE.test(ref)) return;
    if (HOST_PATH.test(ref)) return;
    const isRooted = RUN_ROOT.test(ref);
    // Under a run root, any extension is a member artifact worth checking. Off a
    // run root, only a data-file extension is; a bare or non-rooted source path is
    // almost always the target's code the finding is about, not a local artifact.
    if (!isRooted && !DATA_EXT.test(ref)) return;
    out.add(ref);
  };
  for (const match of text.matchAll(/`([^`\s]+)`/g)) consider(match[1] ?? "");
  // A match never starts inside a hyphenated word: `/standalone-client-gate/logs` is one URL path,
  // not a relative `client-gate/logs` with its leading slash cut off.
  for (const match of text.matchAll(/(?<![\w:/.-])(?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)+(?:\.[A-Za-z0-9]{1,6})?/g)) {
    consider(match[0] ?? "", text[(match.index ?? 0) + match[0].length] ?? "");
  }
  for (const match of text.matchAll(/(?<![\w/.-])([\w-]+\.[A-Za-z0-9]{1,6})\b/g)) consider(match[1] ?? "");
  return [...out];
}

/** Trees a basename search never descends into: run data, dependencies and version control. */
const UNSEARCHED_DIRS = new Set([".horde", "node_modules", ".git"]);

/** Bounded search for a file by name under a directory; artifact dirs and source trees are shallow. */
function fileNamedUnder(dir: string, name: string, depth = 6): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name === name) return true;
    if (entry.isDirectory() && depth > 0 && !UNSEARCHED_DIRS.has(entry.name) && fileNamedUnder(path.join(dir, entry.name), name, depth - 1)) {
      return true;
    }
  }
  return false;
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

export function reportConsistencyWarnings(
  run: HordeRun,
  findings: FindingEntry[],
  clusters: ReturnType<typeof clusterFindings>,
  resources: ResourceEntry[],
): string[] {
  const warnings = new Set<string>();
  const resourceIds = new Set(resources.map((resource) => resource.id));
  for (const finding of findings) {
    if (!finding.concern) warnings.add(`F${finding.id} has no concern metadata; cluster placement is heuristic`);
    if (!finding.support) warnings.add(`F${finding.id} has no support label`);
    const refs = artifactReferences(finding.body);
    const cited = resourceCitations(finding.body);
    if (refs.length > 0 && cited.length === 0) {
      try { validateFindingResourceCitations(run.hordeDir, run.id, finding.body); }
      catch { warnings.add(`F${finding.id} cites an artifact without an R# resource or matching published A#`); }
    }
    for (const ref of refs) {
      // An unexpanded placeholder such as .horde/runs/$RUN/... is a member typo,
      // not a real path; existence-checking it only produces noise.
      if (ref.includes("$")) continue;
      if (!fs.existsSync(path.resolve(run.cwd, ref))) warnings.add(`F${finding.id} artifact path is missing: ${ref}`);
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
    if (post.runId !== run.id || !/^member-\d+$/.test(post.author)) continue;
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
  const known = new Set(resources.map((resource) => resource.id));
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
  warnings.push(...executionClaimWarnings(label, text));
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
  const known = new Set(resources.map((resource) => resource.id));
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

/**
 * Remove each offending citation token from generated prose, replacing it with a neutral marker
 * that carries no id or path, so recomputing the warnings over the result does not re-flag it.
 */
export function stripCitations(text: string, tokens: string[]): { text: string; removed: string[] } {
  let out = text;
  const removed: string[] = [];
  for (const token of new Set(tokens)) {
    const pattern = /^[VR]\d+$/.test(token) ? new RegExp(`\\b${token}\\b`, "g") : new RegExp(escapeRegExp(token), "g");
    const replaced = out.replace(pattern, "[citation removed]");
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
