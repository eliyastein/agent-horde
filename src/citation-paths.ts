import * as fs from "node:fs";
import * as path from "node:path";
import { listResources } from "./ledger/resources.js";

/** File extensions that make a token a plausible path rather than prose. */
export const FILE_EXT =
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

/**
 * Bare names of web conventions. Prose such as "no ads.txt or sellers.json entry" names the kind
 * of file a site publishes, not a file of the run, so it is not existence-checked (#232).
 */
const WEB_CONVENTION = /^(?:app-)?ads\.txt$|^sellers\.json$|^robots\.txt$|^security\.txt$|^sitemap\.xml$/i;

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
    // A note cut at its length cap ends in an ellipsis: the token before it is part of a path.
    if (followedBy === "…") return;
    const ref = raw.replace(/[.,;:]+$/, "").replace(/^\.\//, "");
    if (ref === "") return;
    if (ref.startsWith("/") || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) return;
    if (/[{}*$]/.test(ref)) return;
    if (PATH_TEMPLATE.test(ref)) return;
    if (HOST_PATH.test(ref)) return;
    if (WEB_CONVENTION.test(ref)) return;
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
export function fileNamedUnder(dir: string, name: string, depth = 6): boolean {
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
 * Resource notes whose cited data files do not exist under the run tree, as acceptance issues for
 * the freeze gate. A stale registry path (a note pointing at a file that was never created) is held
 * against acceptance rather than only annotated, so it must be amended before the run reads as
 * reviewed instead of being inherited by the deliverable (#161).
 */
export function missingResourcePaths(hordeDir: string, runId: string): string[] {
  const runDir = path.join(hordeDir, "runs", runId);
  // A note commonly writes a path already rooted at the horde dir
  // (`.horde/runs/<id>/artifacts/x`). hordeDir itself ends in `.horde`, so such a
  // ref only resolves against the target dir above it; resolving it against runDir
  // or hordeDir would double the `.horde` segment and report a present path missing.
  const roots = [runDir, path.join(runDir, "artifacts"), hordeDir, path.dirname(hordeDir)];
  const issues: string[] = [];
  for (const resource of listResources(hordeDir)) {
    // Only the owning run can amend a note, so a resource carried from an earlier run is not
    // this run's acceptance debt even when its prior-run path has since gone (#172).
    if (resource.ownerRunId !== runId) continue;
    for (const ref of citedDataFiles(resource.note ?? "")) {
      const mustBeFile = FILE_EXT.test(ref);
      const present = roots.some((root) => {
        try {
          const stat = fs.statSync(path.resolve(root, ref));
          return mustBeFile ? stat.isFile() : stat.isFile() || stat.isDirectory();
        } catch {
          return false;
        }
      });
      const base = ref.replace(/^\.\//, "").split("/").pop() ?? ref;
      if (!present && !fileNamedUnder(runDir, base)) {
        issues.push(`R${resource.id}: resource note cites a path that does not exist: ${ref}; amend the note or drop the citation`);
      }
    }
  }
  return issues;
}
