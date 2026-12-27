import * as fs from "node:fs";
import * as path from "node:path";
import { oneLine } from "../format.js";
import { LEDGER_NAMES } from "../ledger/files.js";
import { childEnv, execPi, getPiInvocation } from "../member.js";
import { parsePlannerOutput } from "./swarm.js";
import { hordeLabel } from "./types.js";
import type { HordeRun, HordeState, Swarm } from "./types.js";

/** How long a run helper may run when nothing else sizes it. */
const POSTMORTEM_TIMEOUT_MS = Number(process.env.PI_HORDE_POSTMORTEM_MS) || 300_000;

/** Inlined characters the base timeout is sized for. */
const TIMEOUT_CHARS = 100_000;

/**
 * A run helper's timeout: the base for up to 100k inlined characters, growing in proportion past
 * that. A deliverable over the ledgers of two runs (about 250k characters) needed more than the
 * flat five minutes and failed at it (#232). `PI_HORDE_POSTMORTEM_MS` names a flat value.
 */
export function helperTimeoutMs(inlinedChars: number): number {
  if (Number(process.env.PI_HORDE_POSTMORTEM_MS)) return POSTMORTEM_TIMEOUT_MS;
  return Math.round(POSTMORTEM_TIMEOUT_MS * Math.max(1, inlinedChars / TIMEOUT_CHARS));
}

/** How long the planner that partitions a task between hordes may run. */
const PLANNER_TIMEOUT_MS = Number(process.env.PI_HORDE_PLANNER_MS) || 300_000;

const POSTMORTEM_SYSTEM_PROMPT =
  "You are a post-mortem reviewer for a multi-agent horde run. You have read-only tools. " +
  "Critique the run and the orchestrating extension, not just the underlying project. Be " +
  "concrete: name the observed pattern and the change you recommend. Prefer a short, " +
  "high-signal report over a long one.";

const DELIVERABLE_SYSTEM_PROMPT =
  "You are the synthesis member of a horde. You have read-only tools and must produce one " +
  "deliverable that answers the task the horde was given, not a summary of the process.";

const SWARM_DELIVERABLE_SYSTEM_PROMPT =
  "You are the synthesis member of a swarm of hordes. You have read-only tools and must merge the " +
  "hordes' deliverables into one deliverable that answers the task, keeping every claim attributed " +
  "to the horde that made it and to the acceptance status that horde recorded.";

const PLANNER_SYSTEM_PROMPT =
  "You are the planner for a swarm of agent hordes. You have read-only tools. You partition one task " +
  "into disjoint workstreams that independent teams can work in parallel without overlapping. You " +
  "output only the JSON you are asked for.";

/** A helper's command line, and the task it reads on stdin. */
interface HelperInvocation {
  command: string;
  args: string[];
  input: string;
}

type HelperLabel = "post-mortem" | "deliverable" | "deliverable correction" | "swarm deliverable" | "planner";

/** Run a one-shot pi helper and return its output, or a one-line failure text. */
async function runHelper(
  label: HelperLabel,
  invocation: HelperInvocation,
  options: { cwd: string; signal: AbortSignal; timeoutMs?: number | undefined },
): Promise<{ text: string; failed: boolean }> {
  const timeoutMs = options.timeoutMs ?? POSTMORTEM_TIMEOUT_MS;
  const result = await execPi(invocation, {
    input: invocation.input,
    cwd: options.cwd,
    env: childEnv(),
    timeoutMs,
    signal: options.signal,
  });
  const text = result.stdout.trim();
  if (result.timedOut) {
    return { text: `${label} agent failed: timed out after ${Math.round(timeoutMs / 1000)}s`, failed: true };
  }
  if (result.code !== 0 || text === "") {
    const detail = oneLine(result.stderr.trim() || "no output", 200);
    return { text: `${label} agent failed (code ${result.code ?? "signal"}): ${detail}`, failed: true };
  }
  return { text, failed: false };
}

/**
 * Read-only pi invocation with its own session directory. The task goes on stdin: it carries the
 * inlined ledgers, and on the command line 260 KB of them made every process listing on the machine
 * huge (#232) and would pass the 128 KB Linux allows one argument.
 */
function readOnlyInvocation(
  sessions: string,
  model: string | undefined,
  systemPrompt: string,
  task: string,
): HelperInvocation {
  fs.mkdirSync(sessions, { recursive: true });
  const args = ["-p", "--tools", "read,grep,find,ls", "--session-dir", sessions];
  if (model) args.push("--model", model);
  args.push("--approve", "--append-system-prompt", systemPrompt);
  return { ...getPiInvocation(args), input: task };
}

/** Per-file and total byte caps for inlined helper content; a larger file stays on the read tool. */
const INLINE_FILE_CAP = Number(process.env.PI_HORDE_INLINE_FILE_CAP) || 64_000;
const INLINE_TOTAL_CAP = Number(process.env.PI_HORDE_INLINE_TOTAL_CAP) || 262_144;

/** The frozen snapshot copy of a ledger when finalize wrote one, else the live ledger. */
function frozenLedger(run: HordeRun, name: string): string {
  const frozen = path.join(run.runDir, "snapshot", `${name}.md`);
  return fs.existsSync(frozen) ? frozen : path.join(run.hordeDir, `${name}.md`);
}

/**
 * Inline the given files' contents so a one-shot helper spends its model calls on synthesis rather
 * than on reading frozen files it was handed. Content is frozen under `snapshot/` before the helper
 * starts, so a tool round trip per file adds latency without adding information (#150). Returns the
 * verbatim chunks and the files left for the read tool because they are past the caps; an absent or
 * empty file is simply dropped.
 */
export function embedFiles(paths: string[]): { chunks: string[]; readInstead: string[]; chars: number } {
  const chunks: string[] = [];
  const readInstead: string[] = [];
  let total = 0;
  for (const file of paths) {
    let content: string;
    try {
      content = fs.readFileSync(file, "utf-8");
    } catch {
      continue; // absent: nothing to read or inline
    }
    const trimmed = content.trim();
    if (trimmed === "") continue;
    if (trimmed.length > INLINE_FILE_CAP || total + trimmed.length > INLINE_TOTAL_CAP) {
      readInstead.push(file);
      continue;
    }
    total += trimmed.length;
    chunks.push(`===== ${file} =====\n${trimmed}`);
  }
  return { chunks, readInstead, chars: total };
}

/** A run helper's invocation: frozen ledgers and run files are inlined, the rest left to the read tool. */
function helperInvocation(
  run: HordeRun,
  sessionDir: string,
  systemPrompt: string,
  task: string,
): HelperInvocation & { timeoutMs: number } {
  const ledgerFiles = LEDGER_NAMES.map((name) => frozenLedger(run, name));
  // Point any surviving read-tool reference at the frozen copy, for a ledger too large to inline.
  LEDGER_NAMES.forEach((name, index) => {
    const frozen = ledgerFiles[index];
    const live = path.join(run.hordeDir, `${name}.md`);
    if (frozen !== live) task = task.split(live).join(frozen);
  });
  const files = [
    ...ledgerFiles,
    ...["REPORT", "SUMMARY", "ACCEPTANCE", "COLLABORATION", "SYSTEM", "TASK", "ANSWER", "DELIVERABLE", "PLAN"].map((name) =>
      path.join(run.runDir, `${name}.md`),
    ),
  ];
  const { chunks, readInstead, chars } = embedFiles(files);
  task += `\nThe frozen acceptance snapshot governs: exclude unreviewed, disputed or stale artifacts from recommended runnable outputs. ` +
    "acceptedDocuments establishes document-criteria review only; recommend runnable outputs only from acceptedRunnableArtifacts. Preserve recorded peer confirmation even if acceptance remains incomplete. " +
    "Disclose partial checks and unresolved coverage. Legacy verified labels alone do not establish a full reproduction.";
  if (readInstead.length) {
    task += `\nRead these with the read tool (too large to include inline): ${readInstead.join(", ")}.`;
  }
  if (chunks.length) {
    task += `\n\nThe files below are included verbatim; do not re-read a file that appears here.\n\n${chunks.join("\n\n")}`;
  }
  return { ...readOnlyInvocation(path.join(run.runDir, sessionDir), run.model, systemPrompt, task), timeoutMs: helperTimeoutMs(chars) };
}

function postmortemTask(run: HordeRun): string {
  return [
    `Audit the completed horde run ${run.id} and report defects or improvements in the horde`,
    `logic and its output. The task the horde was given: ${oneLine(run.prompt, 400)}`,
    `These files are included inline below (listed here for reference); do not re-read a file that appears inline:`,
    `- ${path.join(run.runDir, "REPORT.md")}`,
    `- ${path.join(run.runDir, "SYSTEM.md")}`,
    `- ${path.join(run.runDir, "SUMMARY.md")}`,
    `- ${path.join(run.runDir, "DELIVERABLE.md")} (already written; review the artifact the operator reads)`,
    `- ${path.join(run.hordeDir, "FINDINGS.md")}`,
    `- ${path.join(run.hordeDir, "IDEAS.md")}`,
    `- ${path.join(run.hordeDir, "BOARD.md")}`,
    `- ${path.join(run.hordeDir, "CLAIMS.md")}`,
    `- ${path.join(run.hordeDir, "FACTS.md")}`,
    `- ${path.join(run.hordeDir, "RESOURCES.md")}`,
    `- ${path.join(run.hordeDir, "CONCERNS.md")}`,
    `- ${run.runDir}/member-*.log`,
    `- ${run.runDir}/ANSWER.md (when a solve was proposed)`,
    `- ${run.runDir}/TASK.md`,
    ``,
    ...(run.verifier
      ? [
          `${run.verifier} held the verifier role: it was told to reproduce other members'`,
          `findings using revision-scoped 'horde review'. Count its current-revision V# records`,
          `in COLLABORATION.md and ACCEPTANCE.json, separating full-scope support, limitations,`,
          `and disputes. Legacy verified= headings are historical metadata, not the review count.`,
          `Acceptance already consumes scoped reviews: unchecked assertions can correctly leave`,
          `a reviewed finding incomplete. Do not diagnose missing verification solely from an absent`,
          `legacy label. Check whether prose overstates the checked scope and whether its coverage`,
          `claim matches the finding-id high-water mark in`,
          `FINDINGS.md at the time it was posted.`,
          ``,
        ]
      : []),
    `Produce a concise markdown post-mortem with these sections:`,
    `## Verdict`,
    `## What worked`,
    `## Defects in the horde logic`,
    `## Improvements`,
    `## Run metrics`,
    ``,
    `Look for duplication, overlapping work, dead or unclaimed items, stop behavior, unused`,
    `features, unverified findings presented as settled, and anything that made the output worse.`,
    `Judge the deliverable against the task above, not against a fixed report format. CLAIMS.md`,
    `is for disputed hypotheses, while ownership is recorded in IDEAS.md; an empty claims ledger`,
    `is not itself a defect. Concern slugs in CONCERNS.md that name the same subject are a`,
    `coordination defect. Base every claim on the files. Do not modify any file. Output only`,
    `the markdown post-mortem.`,
  ].join("\n");
}

export function deliverableTask(run: HordeRun): string {
  return [
    `Produce the single deliverable for horde run ${run.id}.`,
    ``,
    `The task the horde was given:`,
    ``,
    run.prompt,
    ``,
    ...(run.slice ? [`This horde owned one workstream of that task: ${run.slice}`, `Deliver that workstream's part of the answer.`, ``] : []),
    `These files are included inline below (listed here for reference); do not re-read a file that appears inline:`,
    `- ${path.join(run.runDir, "REPORT.md")}`,
    `- ${path.join(run.runDir, "SUMMARY.md")}`,
    `- ${path.join(run.hordeDir, "FINDINGS.md")}`,
    `- ${path.join(run.hordeDir, "IDEAS.md")}`,
    `- ${path.join(run.hordeDir, "BOARD.md")}`,
    `- ${path.join(run.hordeDir, "FACTS.md")}`,
    `- ${path.join(run.hordeDir, "CLAIMS.md")}`,
    `- ${path.join(run.hordeDir, "RESOURCES.md")}`,
    `- ${path.join(run.hordeDir, "CONCERNS.md")}`,
    ...(run.plan ? [`- ${path.join(run.runDir, "PLAN.md")}`] : []),
    ``,
    `Produce the artifact the task actually asks for, in the form that task implies. A research`,
    `question wants an analysis or an answer; a creative brief wants the work itself; an`,
    `engineering task wants the spec, patch, or design; an R&D question wants the findings and`,
    `their uncertainty. Do not impose a fixed report skeleton, and drop any metadata that does`,
    `not fit this task.`,
    ``,
    ...(run.sauron?.results.length ? [
      "Consider relevant results from the Sauron section of REPORT.md. Cross-check against the frozen ledgers.",
      "Treat worker summaries and board posts as unverified leads unless supported by recorded evidence.",
    ] : []),
    `Ground the deliverable in current-revision reviews and evidence in COLLABORATION.md and`,
    `ACCEPTANCE.json. Separate full-scope support, limited/inconclusive checks, disputes, and`,
    `unreviewed claims. A tested mechanism does not establish unchecked reachability or impact.`,
    `Legacy verified= headings are historical metadata, not the authoritative review count.`,
    `Take any count of accepted, disputed, limited or unreviewed items from ACCEPTANCE.json, and`,
    `do not state a count that it contradicts.`,
    `Preserve the reporter's support label and attribute stronger checks to their V# review scope. Fold`,
    `every delta finding (tagged delta=#F) into the parent concern it extends, and for each`,
    `concern with a definition in CONCERNS.md, state it once rather than repeating the same`,
    `conclusion across sections. Use the importance and support labels when they help a reader`,
    `weigh a claim, and omit them when they add nothing. Preserve the distinction between`,
    `reproduction and reasoning: do not present a design, model, or source reading as a`,
    `measurement. State that something was not run, does not exist or does not work only when a`,
    `finding, fact or review records an attempt at it. With no recorded attempt, write "not`,
    `attempted in this run" and do not list the item as a defect. When a recorded attempt failed`,
    `because the environment lacked a prerequisite, name the prerequisite as an environment note.`,
    `Verify that every cited R# and run-artifact path exists. Do not restate`,
    `per-member work or describe the horde process. Output only markdown.`,
  ].join("\n");
}

/** Spawn the read-only reviewer that audits the finished run. */
export async function runPostmortem(state: HordeState, run: HordeRun): Promise<string | undefined> {
  if (state.disposed) return undefined;
  const invocation = helperInvocation(
    run,
    "postmortem-sessions",
    POSTMORTEM_SYSTEM_PROMPT,
    postmortemTask(run),
  );
  const controller = new AbortController();
  run.postmortemAbort = controller;
  try {
    const result = await runHelper("post-mortem", invocation, { cwd: run.cwd, signal: controller.signal, timeoutMs: invocation.timeoutMs });
    run.postmortemError = result.failed ? result.text : undefined;
    return result.text;
  } finally {
    run.postmortemAbort = undefined;
  }
}

/** Spawn the synthesis member that writes the single merged deliverable. */
export async function runDeliverable(state: HordeState, run: HordeRun): Promise<string | undefined> {
  if (state.disposed) return undefined;
  const invocation = helperInvocation(
    run,
    "deliverable-sessions",
    DELIVERABLE_SYSTEM_PROMPT,
    deliverableTask(run),
  );
  const controller = new AbortController();
  run.deliverableAbort = controller;
  try {
    const result = await runHelper("deliverable", invocation, { cwd: run.cwd, signal: controller.signal, timeoutMs: invocation.timeoutMs });
    run.deliverableError = result.failed ? result.text : undefined;
    return result.text;
  } finally {
    run.deliverableAbort = undefined;
  }
}

const DRAFT_START = "===== DELIVERABLE.md as written =====";
const DRAFT_END = "===== end of DELIVERABLE.md as written =====";

/** The task for the one correction pass a deliverable gets when its citations are objectively wrong. */
export function deliverableCorrectionTask(run: HordeRun, draft: string, errors: string[]): string {
  return [
    `The deliverable you wrote for horde run ${run.id} has citations that are objectively wrong:`,
    ``,
    ...errors.map((error) => `- ${error}`),
    ``,
    `Return the complete deliverable with only those citations corrected. For each one, cite the`,
    `review or resource that does support the sentence at the current revision, when`,
    `COLLABORATION.md or RESOURCES.md records one. Otherwise remove the citation and reword the`,
    `sentence so it claims only what the ledgers support. Change nothing else: keep every other`,
    `sentence, table and heading as it is. Output only markdown.`,
    ``,
    `The deliverable as written is between the two marker lines below. The markers, and anything`,
    `after the second one, are not part of it.`,
    ``,
    DRAFT_START,
    draft,
    DRAFT_END,
  ].join("\n");
}

/**
 * Send a deliverable back to its writer once with its wrong citations named. Finalize used to
 * strike them and leave markers in the operator's text; the writer can cite the right review or
 * reword the sentence, which a string replacement cannot (#174).
 */
export async function correctDeliverable(state: HordeState, run: HordeRun, draft: string, errors: string[]): Promise<string | undefined> {
  if (state.disposed) return undefined;
  const invocation = helperInvocation(run, "deliverable-sessions", DELIVERABLE_SYSTEM_PROMPT, deliverableCorrectionTask(run, draft, errors));
  const controller = new AbortController();
  run.deliverableAbort = controller;
  try {
    // On a failed pass the draft stands, and the wrong citations are struck from it as before.
    const result = await runHelper("deliverable correction", invocation, { cwd: run.cwd, signal: controller.signal, timeoutMs: invocation.timeoutMs });
    return result.failed ? undefined : result.text;
  } finally {
    run.deliverableAbort = undefined;
  }
}

function swarmDeliverableTask(swarm: Swarm): string {
  const dir = swarm.dir ?? "";
  return [
    `Produce the single merged deliverable for swarm ${swarm.id}: ${swarm.hordes} hordes worked disjoint`,
    `workstreams of one task in parallel, and each wrote its own deliverable.`,
    ``,
    `The task the swarm was given:`,
    ``,
    swarm.prompt,
    ``,
    `The partition:`,
    ...(swarm.partition ?? []).map((slice, index) => `- ${hordeLabel(index + 1)}: ${slice}`),
    ``,
    `Read these with the read tool:`,
    `- ${path.join(dir, "SWARM.md")}`,
    ...swarm.runs.flatMap((run) => [
      `- ${path.join(run.runDir, "DELIVERABLE.md")} (${hordeLabel(run.horde)}; absent when that horde was hard-stopped)`,
      `- ${path.join(run.runDir, "REPORT.md")} (${hordeLabel(run.horde)})`,
      `- ${path.join(run.runDir, "ACCEPTANCE.md")} (${hordeLabel(run.horde)}; when present)`,
      `- ${path.join(run.runDir, "ANSWER.md")} (${hordeLabel(run.horde)}; when a solve was proposed)`,
    ]),
    ``,
    `Merge the hordes' deliverables into one artifact that answers the whole task in the form the task`,
    `implies. Keep every claim attributed to its horde (${swarm.runs.map((run) => hordeLabel(run.horde)).join(", ")})`,
    `and keep the acceptance label its horde recorded; do not upgrade a claim's support by combining`,
    `hordes, since no horde reviewed another's work. Where hordes overlap or contradict each other, say`,
    `so and keep both attributions. Name any workstream whose horde produced no deliverable. Do not`,
    `describe the process. Output only markdown.`,
  ].join("\n");
}

/** Spawn the synthesis member that merges the hordes' deliverables into the swarm's. */
export async function runSwarmDeliverable(state: HordeState, swarm: Swarm): Promise<string | undefined> {
  if (state.disposed || !swarm.dir) return undefined;
  const invocation = readOnlyInvocation(
    path.join(swarm.dir, "deliverable-sessions"),
    swarm.runs[0]?.model,
    SWARM_DELIVERABLE_SYSTEM_PROMPT,
    swarmDeliverableTask(swarm),
  );
  const controller = new AbortController();
  swarm.deliverableAbort = controller;
  try {
    return (await runHelper("swarm deliverable", invocation, { cwd: swarm.cwd, signal: controller.signal })).text;
  } finally {
    swarm.deliverableAbort = undefined;
  }
}

function plannerTask(prompt: string, hordes: number): string {
  return [
    `Partition the task below into exactly ${hordes} disjoint workstreams for ${hordes} independent teams`,
    `that will work in parallel in this directory without talking to each other. Each workstream must`,
    `be self-contained, must not overlap another, and should take about the same effort; together they`,
    `must cover the whole task. Give each workstream one acceptance criterion a team can check on its`,
    `own. Read the working directory as needed to split the task along real seams (modules, inputs,`,
    `chapters, question groups); do not modify anything.`,
    ``,
    `Output ONLY a JSON array of exactly ${hordes} objects, nothing before or after it:`,
    `[{"workstream": "<what this team does>", "acceptance": "<how the team knows it is done>"}, ...]`,
    ``,
    `Task:`,
    ``,
    prompt,
  ].join("\n");
}

/**
 * Partition a plain prompt between the hordes with a read-only planner. Returns the H slices,
 * or the reason the launch must stop: a planner that cannot produce H distinct workstreams
 * would have every horde doing the same work.
 */
export async function runPlanner(
  state: HordeState,
  input: { dir: string; cwd: string; model: string | undefined; prompt: string; hordes: number },
): Promise<{ slices: string[] } | { error: string }> {
  if (state.disposed) return { error: "session shut down" };
  const invocation = readOnlyInvocation(
    path.join(input.dir, "planner-sessions"),
    input.model,
    PLANNER_SYSTEM_PROMPT,
    plannerTask(input.prompt, input.hordes),
  );
  const controller = new AbortController();
  state.plannerAbort = controller;
  try {
    const result = await runHelper("planner", invocation, {
      cwd: input.cwd, signal: controller.signal, timeoutMs: PLANNER_TIMEOUT_MS,
    });
    if (result.failed) return { error: result.text };
    return parsePlannerOutput(result.text, input.hordes);
  } finally {
    state.plannerAbort = undefined;
  }
}
