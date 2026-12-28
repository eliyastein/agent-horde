export const MAX_MEMBERS = 12;

/** Hordes per swarm; `H/M` launches H hordes of M members. */
export const MAX_HORDES = 4;

export const USAGE = [
  "usage: /agent-horde [--sauron] [--dashboard[=<port>]] [--no-verifier] [--until-stop] [--budget=<usd>]",
  "                   [--context-cap=<tokens>] <count> <prompt>",
  "                                          spawn <count> members with the same prompt;",
  "                                          <count> may be H/M: H hordes of M members, the",
  "                                          task partitioned between the hordes by a planner",
  "       /agent-horde --config=<file.json> [flags] [prompt]",
  "                                          launch the run a JSON file describes: prompt, count,",
  "                                          launch flags and, per member, a model and a",
  "                                          workstream; flags and a prompt given here win",
  "       /agent-horde --continue            rerun the directory's last run with its prompt and",
  "                                          roster; the prior run's ledger is inherited",
  "       /agent-horde status [target]       show the active run",
  "       /agent-horde stop-hard [target]    terminate members now (SIGTERM, then SIGKILL)",
  "       /agent-horde stop-clean [target]   let members wrap up, then reconcile their ideas",
  "       /agent-horde stop-clean postmortem [target] [--grace <s>]",
  "                                          additionally run a post-mortem on the run",
  "       /agent-horde pause [target]        suspend members (SIGSTOP)",
  "       /agent-horde resume [target]       resume suspended members (SIGCONT)",
  "       /agent-horde tell sauron <task>  hand the --sauron watcher a task its worker runs",
  "       /agent-horde tell [target] <text>  send running members an instruction; each reads it",
  "                                          at its next turn. Name 'all' first when the text",
  "                                          itself starts with a number or a target",
  "       /agent-horde plan [--dashboard[=<port>]] [--no-verifier] [--until-stop] [--budget=<usd>]",
  "                   [--context-cap=<tokens>] <count> <a; b; ...>",
  "                                          partition members across workstreams; with H/M",
  "                                          the layers go round-robin to the hordes",
  "       /agent-horde help                  show this text",
  "",
  "target is 'all' (default), 'member-N', 'N', 'hN' (one horde), 'hN:member-M', 'hN:M', or a",
  "comma/space separated list; a bare member names that member in every horde.",
  `count is a whole number from 1 to ${MAX_MEMBERS}, or H/M with H from 1 to ${MAX_HORDES}`,
  "--sauron picks a watcher model that automatically runs follow-up tasks with member tools.",
  "--dashboard serves a read-only localhost dashboard (default port 7433, or",
  "PI_HORDE_DASHBOARD_PORT); --dashboard=<port> picks the port.",
  "--no-verifier skips the default verifier role that runs of 3 or more members assign",
  "to their last member.",
  "--until-stop keeps the whole horde working until you run stop-clean or stop-hard: a",
  "validated solve is banked as the current answer and a member that finishes gets a fresh",
  "session told to add new ideas.",
  "--budget=<usd> clean-stops the run (every horde of a swarm) once the members' combined",
  "spend reaches that many dollars.",
  "--context-cap=<tokens> makes each member compact its own context once it passes that many",
  "tokens, instead of only near the model's full context window.",
].join("\n");

/** One token of a control target: a horde, a member in every horde, or a member of one horde. */
export interface TargetItem {
  /** 1-based horde index (`h2`); absent for every horde. */
  horde?: number;
  /** `member-N`; absent for every member of the horde. */
  member?: string;
}

/** Which hordes and members a control command applies to. */
export type HordeTarget =
  | { kind: "all" }
  | { kind: "selection"; items: TargetItem[] };

type HordeStopMode = "hard" | "clean";

/** The `--dashboard[=<port>]` launch flag; `port` is undefined for the default. */
export interface DashboardOption {
  port?: number | undefined;
}

type HordeArgs =
  | { kind: "usage"; error?: string }
  | { kind: "help" }
  | { kind: "status"; target: HordeTarget }
  | { kind: "stop"; mode: HordeStopMode; target: HordeTarget; postmortem: boolean; graceMs?: number | undefined }
  | { kind: "pause"; target: HordeTarget }
  | { kind: "resume"; target: HordeTarget }
  | {
      /** `/agent-horde --continue`: relaunch the directory's most recent run with its prompt and roster. */
      kind: "continue";
      dashboard?: DashboardOption | undefined;
      noVerifier?: boolean | undefined;
      sauron?: boolean | undefined;
      untilStop?: boolean | undefined;
      budget?: number | undefined;
      contextCap?: number | undefined;
    }
  | { kind: "tell"; target: HordeTarget; text: string }
  | { kind: "tell-sauron"; horde?: number; text: string }
  | {
      /** `/agent-horde --config=<file>`: the file is read and checked at launch, not here. */
      kind: "config";
      path: string;
      /** A prompt typed after the flags; it replaces the file's. */
      prompt?: string | undefined;
      dashboard?: DashboardOption | undefined;
      noVerifier?: boolean | undefined;
      sauron?: boolean | undefined;
      untilStop?: boolean | undefined;
      budget?: number | undefined;
      contextCap?: number | undefined;
    }
  | {
      kind: "run";
      /** Concurrent hordes; `12` is one horde, `3/12` three. */
      hordes: number;
      /** Members per horde. */
      count: number;
      prompt: string;
      plan?: string[] | undefined;
      dashboard?: DashboardOption | undefined;
      /** Present (true) only when `--no-verifier` was given. */
      noVerifier?: boolean | undefined;
      sauron?: boolean | undefined;
      /** Present (true) only when `--until-stop` was given. */
      untilStop?: boolean | undefined;
      /** Dollar spend at which the run clean-stops itself; present only when `--budget` was given. */
      budget?: number | undefined;
      /** Member context size in tokens that triggers compaction; only with `--context-cap`. */
      contextCap?: number | undefined;
      /** Per-member model (`provider/id`) from a config file; entry N-1 is member-N, absent for the run's model. */
      memberModels?: Array<string | undefined> | undefined;
      /** 0-based member index owning each `plan` layer, from a config file; absent deals layers round-robin. */
      planOwners?: number[] | undefined;
    };

export type HordeRunArgs = Extract<HordeArgs, { kind: "run" }>;
export type HordeConfigArgs = Extract<HordeArgs, { kind: "config" }>;

const HORDE_TOKEN = /^h(\d+)$/i;
const MEMBER_TOKEN = /^(?:member-)?(\d+)$/i;

function memberName(token: string): string | undefined {
  const match = MEMBER_TOKEN.exec(token);
  if (!match) return undefined;
  const index = Number(match[1]);
  return index >= 1 && index <= MAX_MEMBERS ? `member-${index}` : undefined;
}

function hordeIndex(token: string): number | undefined {
  const match = HORDE_TOKEN.exec(token);
  if (!match) return undefined;
  const index = Number(match[1]);
  return index >= 1 && index <= MAX_HORDES ? index : undefined;
}

/** `h2`, `h2:member-3`, `h2:3`, `member-3`, or `3`; undefined for anything else. */
function parseTargetItem(token: string): TargetItem | undefined {
  const colon = token.indexOf(":");
  if (colon === -1) {
    const horde = hordeIndex(token);
    if (horde !== undefined) return { horde };
    const member = memberName(token);
    return member === undefined ? undefined : { member };
  }
  const horde = hordeIndex(token.slice(0, colon));
  const member = memberName(token.slice(colon + 1));
  return horde === undefined || member === undefined ? undefined : { horde, member };
}

function parseTargets(raw: string): HordeTarget | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "all" };
  const items: TargetItem[] = [];
  for (const token of trimmed.split(/[\s,]+/).filter(Boolean)) {
    if (token.toLowerCase() === "all") return { kind: "all" };
    const item = parseTargetItem(token);
    if (!item) return undefined;
    items.push(item);
  }
  return items.length > 0 ? { kind: "selection", items } : { kind: "all" };
}

const TARGET_ERROR = "invalid target; use all, member-N, N, hN, or hN:member-M";

const TELL_ERROR = "tell usage: /agent-horde tell [target] <text>";
const TELL_SAURON_ERROR = "tell sauron usage: /agent-horde tell sauron <task>, or tell hN:sauron <task> in a swarm";

/**
 * `tell [target] <text>`: the leading tokens that read as targets are the target, the rest is the
 * instruction, kept as typed. No leading target means every member.
 */
function parseTell(rest: string): { target: HordeTarget; text: string } | { horde?: number; task: string } | { error: string } {
  const watcher = /^(?:(h\d+):)?sauron(?:[\s,]+|$)/i.exec(rest.trim());
  if (watcher) {
    const horde = watcher[1] === undefined ? undefined : hordeIndex(watcher[1]);
    const task = rest.trim().slice(watcher[0].length).trim();
    if (task === "" || (watcher[1] !== undefined && horde === undefined)) return { error: TELL_SAURON_ERROR };
    return { ...(horde === undefined ? {} : { horde }), task };
  }
  const items: TargetItem[] = [];
  let all = false;
  let text = rest.trim();
  for (;;) {
    const lead = /^([^\s,]+)[\s,]*/.exec(text);
    const token = lead?.[1] ?? "";
    const item = parseTargetItem(token);
    if (!lead || (token.toLowerCase() !== "all" && !item)) break;
    text = text.slice(lead[0].length);
    if (item) {
      items.push(item);
      continue;
    }
    // `all` ends the target, so the instruction itself may start with a number.
    all = true;
    break;
  }
  if (text === "") return { error: TELL_ERROR };
  return { target: all || items.length === 0 ? { kind: "all" } : { kind: "selection", items }, text };
}

function parseStopRest(
  rest: string,
  mode: HordeStopMode,
):
  | { target: HordeTarget; postmortem: boolean; graceMs?: number | undefined }
  | { error: string } {
  let text = ` ${rest} `;
  let graceMs: number | undefined;
  const graceMatch = /(?:^|\s)--grace(?:=|\s+)(\d+)(?=\s|$)/.exec(text);
  if (graceMatch) {
    const seconds = Number(graceMatch[1]);
    if (!Number.isFinite(seconds) || seconds <= 0) return { error: "invalid --grace; use --grace <seconds>" };
    graceMs = seconds * 1000;
    text = text.replace(graceMatch[0], " ");
  }
  if (/--grace/.test(text)) return { error: "invalid --grace; use --grace <seconds>" };

  let postmortem = false;
  const postMatch = /(?:^|\s)postmortem(?=\s|$)/.exec(text);
  if (postMatch) {
    if (mode !== "clean") return { error: "postmortem is only valid with stop-clean" };
    postmortem = true;
    text = text.replace(postMatch[0], " ");
  }

  const target = parseTargets(text.trim());
  if (!target) return { error: TARGET_ERROR };
  return { target, postmortem, graceMs };
}

const DASHBOARD_FLAG = /^--dashboard(?:=(\S*))?(?=\s|$)/;
const NO_VERIFIER_FLAG = /^--no-verifier(?=\s|$)/;
const UNTIL_STOP_FLAG = /^--until-stop(?=\s|$)/;
const BUDGET_FLAG = /^--budget(?:=(\S*)|\s+(\S+))?(?=\s|$)/;
const CONTEXT_CAP_FLAG = /^--context-cap(?:=(\S*)|\s+(\S+))?(?=\s|$)/;
const CONFIG_FLAG = /^--config(?:=(\S*)|\s+(\S+))?(?=\s|$)/;
const CONFIG_ERROR = "invalid --config; use --config=<file.json>";
const CONFIG_PLACE_ERROR = "--config goes first and replaces the count: /agent-horde --config=<file.json> [flags] [prompt]";
const CONFIG_WORDS = new Set(["plan", "continue", "--continue", "help", "status", "stop", "stop-hard", "stop-clean", "pause", "resume", "tell"]);
const DASHBOARD_ERROR = "invalid --dashboard; use --dashboard or --dashboard=<port 1-65535>";
const BUDGET_ERROR = "invalid --budget; use --budget=<usd>, a positive dollar amount";
const CONTEXT_CAP_ERROR =
  "invalid --context-cap; use --context-cap=<tokens>, a positive whole number";

/** Launch flags found at one position of the command; `rest` is the remaining text. */
interface LaunchFlags {
  rest: string;
  dashboard?: DashboardOption | undefined;
  noVerifier?: boolean | undefined;
  sauron?: boolean | undefined;
  untilStop?: boolean | undefined;
  budget?: number | undefined;
  contextCap?: number | undefined;
  config?: string | undefined;
  error?: string | undefined;
}

function parseDashboardFlag(port: string | undefined): DashboardOption | { error: string } {
  if (port === undefined) return {};
  if (!/^\d+$/.test(port)) return { error: DASHBOARD_ERROR };
  const value = Number(port);
  if (value < 1 || value > 65_535) return { error: DASHBOARD_ERROR };
  return { port: value };
}

function parseBudgetFlag(amount: string | undefined): number | { error: string } {
  if (amount === undefined || !/^\d+(?:\.\d+)?$/.test(amount)) return { error: BUDGET_ERROR };
  const value = Number(amount);
  if (value <= 0) return { error: BUDGET_ERROR };
  return value;
}

function parseContextCapFlag(tokens: string | undefined): number | { error: string } {
  if (tokens === undefined || !/^\d+$/.test(tokens)) return { error: CONTEXT_CAP_ERROR };
  const value = Number(tokens);
  if (value <= 0 || !Number.isSafeInteger(value)) return { error: CONTEXT_CAP_ERROR };
  return value;
}

/** Strip leading launch flags (`--dashboard`, `--budget`, `--context-cap`, ...), in any order. */
function takeLaunchFlags(text: string): LaunchFlags {
  const flags: LaunchFlags = { rest: text.trim() };
  for (;;) {
    const dashboard = DASHBOARD_FLAG.exec(flags.rest);
    if (dashboard) {
      const option = parseDashboardFlag(dashboard[1]);
      if ("error" in option) return { ...flags, error: option.error };
      flags.dashboard = option;
      flags.rest = flags.rest.slice(dashboard[0].length).trim();
      continue;
    }
    const budget = BUDGET_FLAG.exec(flags.rest);
    if (budget) {
      const value = parseBudgetFlag(budget[1] ?? budget[2]);
      if (typeof value !== "number") return { ...flags, error: value.error };
      flags.budget = value;
      flags.rest = flags.rest.slice(budget[0].length).trim();
      continue;
    }
    const contextCap = CONTEXT_CAP_FLAG.exec(flags.rest);
    if (contextCap) {
      const value = parseContextCapFlag(contextCap[1] ?? contextCap[2]);
      if (typeof value !== "number") return { ...flags, error: value.error };
      flags.contextCap = value;
      flags.rest = flags.rest.slice(contextCap[0].length).trim();
      continue;
    }
    const config = CONFIG_FLAG.exec(flags.rest);
    if (config) {
      const file = config[1] ?? config[2];
      if (!file || file.startsWith("--")) return { ...flags, error: CONFIG_ERROR };
      flags.config = file;
      flags.rest = flags.rest.slice(config[0].length).trim();
      continue;
    }
    const noVerifier = NO_VERIFIER_FLAG.exec(flags.rest);
    if (noVerifier) {
      flags.noVerifier = true;
      flags.rest = flags.rest.slice(noVerifier[0].length).trim();
      continue;
    }
    if (/^--sauron(?=\s|$)/.test(flags.rest)) {
      flags.sauron = true;
      flags.rest = flags.rest.slice("--sauron".length).trim();
      continue;
    }
    const untilStop = UNTIL_STOP_FLAG.exec(flags.rest);
    if (untilStop) {
      flags.untilStop = true;
      flags.rest = flags.rest.slice(untilStop[0].length).trim();
      continue;
    }
    return flags;
  }
}

/** Flags given before the subcommand or count win over the same flag given after it. */
function mergeLaunchFlags(leading: LaunchFlags, trailing: LaunchFlags): LaunchFlags {
  return {
    rest: trailing.rest,
    dashboard: leading.dashboard ?? trailing.dashboard,
    noVerifier: leading.noVerifier === true || trailing.noVerifier === true ? true : undefined,
    ...(leading.sauron || trailing.sauron ? { sauron: true } : {}),
    untilStop: leading.untilStop === true || trailing.untilStop === true ? true : undefined,
    budget: leading.budget ?? trailing.budget,
    contextCap: leading.contextCap ?? trailing.contextCap,
    config: leading.config ?? trailing.config,
    error: leading.error ?? trailing.error,
  };
}

const COUNT_ERROR =
  `count must be a whole number from 1 to ${MAX_MEMBERS}, or H/M with H from 1 to ${MAX_HORDES} hordes`;

interface CountedRun {
  hordes: number;
  count: number;
  rest: string;
  flags: LaunchFlags;
}

/** Parse `<count> [flags] <tail>`, where count is `M` or `H/M`. */
function parseCountedRun(text: string, leading: LaunchFlags): CountedRun | { error: string } {
  const match = /^(?:(\d+)\/)?(\d+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return { error: COUNT_ERROR };
  const hordes = match[1] === undefined ? 1 : Number(match[1]);
  const count = Number(match[2]);
  if (count < 1 || count > MAX_MEMBERS || hordes < 1 || hordes > MAX_HORDES) return { error: COUNT_ERROR };
  const flags = mergeLaunchFlags(leading, takeLaunchFlags(match[3] ?? ""));
  if (flags.error) return { error: flags.error };
  if (flags.config !== undefined) return { error: CONFIG_PLACE_ERROR };
  return { hordes, count, rest: flags.rest, flags };
}

function runArgs(parsed: CountedRun, prompt: string, plan?: string[]): HordeRunArgs {
  const { hordes, count, flags } = parsed;
  const args: HordeRunArgs = { kind: "run", hordes, count, prompt };
  if (plan) args.plan = plan;
  if (flags.dashboard) args.dashboard = flags.dashboard;
  if (flags.noVerifier) args.noVerifier = true;
  if (flags.sauron) args.sauron = true;
  if (flags.untilStop) args.untilStop = true;
  if (flags.budget !== undefined) args.budget = flags.budget;
  if (flags.contextCap !== undefined) args.contextCap = flags.contextCap;
  return args;
}

function parsePlan(rest: string, leading: LaunchFlags): HordeArgs {
  const afterPlan = takeLaunchFlags(rest);
  if (afterPlan.error) return { kind: "usage", error: afterPlan.error };
  const parsed = parseCountedRun(afterPlan.rest, mergeLaunchFlags(leading, afterPlan));
  if ("error" in parsed && parsed.error === CONFIG_PLACE_ERROR) return { kind: "usage", error: CONFIG_PLACE_ERROR };
  if ("error" in parsed) {
    return { kind: "usage", error: "plan usage: /agent-horde plan <count> <layer1; layer2; ...>" };
  }
  const layers = parsed.rest
    .split(/[;\n]/)
    .map((layer) => layer.trim())
    .filter(Boolean);
  if (layers.length < 2) {
    return { kind: "usage", error: "plan needs at least 2 layers separated by ';'" };
  }
  if (layers.length < parsed.hordes) {
    return { kind: "usage", error: `plan with ${parsed.hordes} hordes needs at least ${parsed.hordes} layers` };
  }
  return runArgs(parsed, layers.join("; "), layers);
}

/**
 * `--config=<file> [flags] [prompt]`. The count and the workstreams come from the file, so a
 * subcommand or a count after the flags is refused, not read as the first word of a prompt.
 */
function configArgs(flags: LaunchFlags): HordeArgs {
  const head = (/^\S+/.exec(flags.rest)?.[0] ?? "").toLowerCase();
  if (CONFIG_WORDS.has(head) || /^\d+(?:\/\d+)?$/.test(head)) {
    return { kind: "usage", error: `--config does not combine with '${head}'; the file sets the count and the workstreams, and only launch flags and a prompt may follow it` };
  }
  return {
    kind: "config",
    path: flags.config ?? "",
    ...(flags.rest === "" ? {} : { prompt: flags.rest }),
    ...(flags.dashboard ? { dashboard: flags.dashboard } : {}),
    ...(flags.noVerifier ? { noVerifier: true } : {}),
    ...(flags.sauron ? { sauron: true } : {}),
    ...(flags.untilStop ? { untilStop: true } : {}),
    ...(flags.budget === undefined ? {} : { budget: flags.budget }),
    ...(flags.contextCap === undefined ? {} : { contextCap: flags.contextCap }),
  };
}

export function parseHordeArgs(raw: string): HordeArgs {
  const leading = takeLaunchFlags(raw);
  if (leading.error) return { kind: "usage", error: leading.error };
  const trimmed = leading.rest;
  if (leading.config !== undefined) return configArgs(leading);
  const hasFlags =
    leading.sauron || leading.dashboard !== undefined || leading.noVerifier === true || leading.untilStop === true ||
    leading.budget !== undefined || leading.contextCap !== undefined;
  if (trimmed === "") {
    return hasFlags ? { kind: "usage", error: "count is required" } : { kind: "usage" };
  }

  const space = trimmed.search(/\s/);
  const head = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const rest = space === -1 ? "" : trimmed.slice(space + 1);
  if (head === "continue" || head === "--continue") {
    // Launch flags may sit after `--continue` too (`--continue --dashboard`), not only before it.
    const trailing = takeLaunchFlags(rest);
    if (trailing.error) return { kind: "usage", error: trailing.error };
    if (trailing.config !== undefined) return { kind: "usage", error: CONFIG_PLACE_ERROR };
    if (trailing.rest.trim() !== "") return { kind: "usage", error: "--continue takes no prompt; it reuses the last run's" };
    return {
      kind: "continue",
      dashboard: leading.dashboard ?? trailing.dashboard,
      noVerifier: leading.noVerifier === true || trailing.noVerifier === true ? true : undefined,
      ...(leading.sauron || trailing.sauron ? { sauron: true } : {}),
      untilStop: leading.untilStop === true || trailing.untilStop === true ? true : undefined,
      budget: leading.budget ?? trailing.budget,
      contextCap: leading.contextCap ?? trailing.contextCap,
    };
  }
  if (hasFlags && head !== "plan" && !/^\d+(?:\/\d+)?$/.test(head)) {
    return { kind: "usage", error: "launch flags only apply when starting a run" };
  }

  switch (head) {
    case "help":
      return { kind: "help" };
    case "status": {
      const target = parseTargets(rest);
      return target ? { kind: "status", target } : { kind: "usage", error: TARGET_ERROR };
    }
    case "stop":
    case "stop-hard":
    case "stop-clean": {
      const mode: HordeStopMode = head === "stop-clean" ? "clean" : "hard";
      const parsed = parseStopRest(rest, mode);
      if ("error" in parsed) return { kind: "usage", error: parsed.error };
      return {
        kind: "stop",
        mode,
        target: parsed.target,
        postmortem: parsed.postmortem,
        graceMs: parsed.graceMs,
      };
    }
    case "pause": {
      const target = parseTargets(rest);
      return target ? { kind: "pause", target } : { kind: "usage", error: TARGET_ERROR };
    }
    case "tell": {
      const parsed = parseTell(rest);
      if ("error" in parsed) return { kind: "usage", error: parsed.error };
      if ("task" in parsed) return { kind: "tell-sauron", ...(parsed.horde === undefined ? {} : { horde: parsed.horde }), text: parsed.task };
      return { kind: "tell", ...parsed };
    }
    case "plan":
      return parsePlan(rest, leading);
    case "resume": {
      const target = parseTargets(rest);
      return target ? { kind: "resume", target } : { kind: "usage", error: TARGET_ERROR };
    }
  }

  const parsed = parseCountedRun(trimmed, leading);
  if ("error" in parsed) return { kind: "usage", error: parsed.error };
  if (parsed.rest === "") return { kind: "usage", error: "prompt is required" };
  return runArgs(parsed, parsed.rest);
}
