import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { MAX_MEMBERS } from "../args.js";
import type { DashboardOption, HordeRunArgs } from "../args.js";
import { appendRunHeading } from "../ledger/board.js";
import { hordePaths } from "../ledger/files.js";
import { listFacts } from "../ledger/facts.js";
import { ensureFindingIds } from "../ledger/findings.js";
import { claimIdea, listIdeas, seedPlan } from "../ledger/ideas.js";
import { newMemberState } from "../member.js";
import type { SiblingHorde } from "../member.js";
import { VERIFIER_ROLE, memberSystemPrompt, taskMarkdown } from "../prompt.js";
import { repairFloors, repairTurnCap } from "./repair.js";
import type { HordeRun } from "./types.js";

/** Where one horde of a swarm runs and what it was given. */
export interface RunSpec {
  id: string;
  hordeDir: string;
  runDir: string;
  /** 1-based horde index in the swarm. */
  horde: number;
  hordes: number;
  swarmId: string;
  /** The horde's workstream when the swarm partitioned the task. */
  slice?: string | undefined;
  /** The `plan` layers this horde runs as its own plan. */
  plan?: string[] | undefined;
  siblings: SiblingHorde[];
}

/**
 * True when a swarm horde was dealt fewer plan layers than it has members. Its layers then cannot
 * give every member a workstream of its own, so the horde works them as one shared workstream: the
 * horde-level note names it once, and members split it through ideas as in an unplanned run (#146).
 */
export function sharesLayers(hordes: number, plan: string[] | undefined, count: number): boolean {
  return hordes > 1 && plan !== undefined && plan.length > 0 && plan.length < count;
}

/** The 0-based member that owns plan layer `index`: the config file's choice, else round-robin. */
function layerOwner(index: number, count: number, owners: number[] | undefined): number {
  return owners?.[index] ?? index % count;
}

export function planMarkdown(id: string, layers: string[], count: number, shared = false, owners?: number[]): string {
  const header = shared
    ? `${layers.length} workstream(s) shared by all ${count} members; split the work through ideas.`
    : `${layers.length} workstreams across ${count} members.`;
  const owner = (index: number): string => (shared ? "shared by all members" : `owner member-${layerOwner(index, count, owners) + 1}`);
  return [
    `# Plan ${id}`,
    "",
    header,
    "",
    ...layers.map((layer, index) => `- layer ${index + 1} (${owner(index)}): ${layer}`),
    "",
  ].join("\n");
}

/**
 * Per-member instruction for a partitioned run. `plan` deals the layers round-robin and a member
 * left without one verifies. A config file names each layer's owner (`owners`): there a member
 * without a workstream is an ordinary member, and `unowned` is the role each such member gets.
 */
export function assignRoles(plan: string[], count: number, owners?: number[], unowned?: string[]): string[] {
  const roles: string[] = [];
  for (let i = 0; i < count; i++) {
    const owned = plan
      .map((layer, index) => ({ layer, index }))
      .filter((entry) => layerOwner(entry.index, count, owners) === i);
    if (owned.length > 0) {
      roles.push(
        `You own workstream ${owned.map((entry) => `${entry.index + 1} "${entry.layer}"`).join(", ")}. ` +
          `Work only on your workstream; do not duplicate another member's.`,
      );
    } else {
      roles.push(unowned ? (unowned[i] ?? "") : VERIFIER_ROLE);
    }
  }
  return roles;
}

/**
 * Roles for an unpartitioned run: the last member verifies the others' findings
 * once there are at least three members, unless `--no-verifier` was given.
 */
export function defaultRoles(count: number, noVerifier: boolean): string[] {
  const roles = Array.from({ length: count }, () => "");
  if (count >= 3 && !noVerifier) roles[count - 1] = VERIFIER_ROLE;
  return roles;
}

/**
 * Roles for the members a config file gave no workstream: the last of them verifies, once the run
 * has at least three members and `noVerifier` is not set, and the others are ordinary members.
 */
export function unownedRoles(count: number, owners: number[], noVerifier: boolean): string[] {
  const roles = Array.from({ length: count }, () => "");
  const free = roles.map((_, index) => index).filter((index) => !owners.includes(index));
  const last = free.at(-1);
  if (count >= 3 && !noVerifier && last !== undefined) roles[last] = VERIFIER_ROLE;
  return roles;
}

/** Write TASK.md and SYSTEM.md into the allocated run directory and build the run record. */
export function createRun(
  ctx: ExtensionCommandContext,
  parsed: HordeRunArgs,
  spec: RunSpec,
  dashboardUrl: string | undefined,
): { run: HordeRun; roles: string[] } {
  const { count, prompt } = parsed;
  const { id, hordeDir, runDir, plan } = spec;
  const startedAt = Date.now();
  fs.mkdirSync(path.join(runDir, "sessions"), { recursive: true });
  const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const owners = parsed.planOwners;
  const memberModels = parsed.memberModels?.some((entry) => entry !== undefined) ? parsed.memberModels : undefined;
  const roles =
    plan && plan.length > 0 && !sharesLayers(spec.hordes, plan, count)
      ? assignRoles(plan, count, owners, owners && unownedRoles(count, owners, parsed.noVerifier === true))
      : defaultRoles(count, parsed.noVerifier === true);
  const verifierIndex = roles.indexOf(VERIFIER_ROLE);
  const verifier = verifierIndex === -1 ? undefined : `member-${verifierIndex + 1}`;
  const swarm = spec.hordes > 1 ? { id: spec.swarmId, horde: spec.horde, hordes: spec.hordes, slice: spec.slice } : undefined;
  fs.writeFileSync(
    path.join(runDir, "TASK.md"),
    taskMarkdown({
      id, prompt, count, model, memberModels, thinkingLevel: ctx.thinkingLevel, startedAt, verifier, untilStop: parsed.untilStop,
      budget: parsed.budget, contextCap: parsed.contextCap, swarm,
      repairCaps: { ...repairFloors(), turns: repairTurnCap() },
    }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(runDir, "SYSTEM.md"),
    memberSystemPrompt({ hordeDir, count, siblings: spec.siblings }),
    "utf-8",
  );
  fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
  writeManifest(runDir, {
    model, thinking: ctx.thinkingLevel, roles, prompt, swarm,
    // Launch options so `--continue` can relaunch with the same dashboard, budget and caps (#106).
    launch: {
      ...(parsed.dashboard !== undefined ? { dashboard: parsed.dashboard } : {}),
      ...(parsed.untilStop ? { untilStop: true } : {}),
      ...(parsed.budget !== undefined ? { budget: parsed.budget } : {}),
      ...(parsed.contextCap !== undefined ? { contextCap: parsed.contextCap } : {}),
      ...(memberModels ? { memberModels: memberModels.map((entry) => entry ?? null) } : {}),
    },
  });
  const run: HordeRun = {
    id, hordeDir, runDir, prompt, count, startedAt,
    horde: spec.horde,
    hordes: spec.hordes,
    slice: spec.slice,
    siblings: spec.siblings,
    members: Array.from({ length: count }, (_, i) => ({ ...newMemberState(i + 1), model: memberModels?.[i] })),
    controller: new AbortController(),
    controllers: new Map(),
    procs: new Map(),
    cwd: ctx.cwd,
    startFactId: listFacts(hordeDir).reduce((max, fact) => Math.max(max, fact.id), 0),
    startIdeaId: listIdeas(hordeDir).reduce((max, idea) => Math.max(max, idea.id), 0),
    startClosedIdeaIds: listIdeas(hordeDir)
      .filter((idea) => idea.mark === "x" || idea.mark === "!")
      .map((idea) => idea.id),
    stopped: false,
    cleanStopNames: [],
    model,
    thinkingLevel: ctx.thinkingLevel,
    plan,
    planOwners: owners,
    verifier,
    untilStop: parsed.untilStop === true ? true : undefined,
    budget: parsed.budget,
    contextCap: parsed.contextCap,
    resets: [],
    dashboardUrl,
  };
  return { run, roles };
}

function writeManifest(runDir: string, settings: Record<string, unknown>): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const code = createHash("sha256");
  const visit = (dir: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === "tests") continue;
      const file = path.join(dir, name);
      if (fs.statSync(file).isDirectory()) visit(file);
      else if (name.endsWith(".ts")) code.update(path.relative(root, file)).update(fs.readFileSync(file));
    }
  };
  visit(root);
  const config = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^PI_HORDE_(?:REPAIR|REMIND|STALL|RESET|MAX|ALLOW|SOLVED|INBOX|CANARY|DELIVERABLE|POSTMORTEM|CLEANUP|SWARM|PLANNER)/.test(key)));
  fs.writeFileSync(path.join(runDir, "MANIFEST.json"), JSON.stringify({ protocol: 1, codeHash: code.digest("hex"),
    promptHash: createHash("sha256").update(String(settings.prompt)).digest("hex"),
    systemHash: createHash("sha256").update(fs.readFileSync(path.join(runDir, "SYSTEM.md"))).digest("hex"), settings, config }, null, 2));
}

/** Stamp legacy finding ids, open the run's board section, and seed a partitioned plan. */
export async function seedRun(run: HordeRun): Promise<void> {
  const { hordeDir, id, plan, count } = run;
  // One-time migration: stamp ids onto legacy findings so ids stay stable.
  await ensureFindingIds(hordeDir);
  await appendRunHeading(hordeDir, id, run.prompt);
  if (!plan || plan.length === 0) return;
  const shared = sharesLayers(run.hordes ?? 1, plan, count);
  fs.writeFileSync(path.join(run.runDir, "PLAN.md"), planMarkdown(id, plan, count, shared, run.planOwners), "utf-8");
  const seeded = await seedPlan(hordeDir, plan);
  // A shared layer has no single owner: its seeded idea stays open for members to split.
  if (shared) return;
  for (const [index, idea] of seeded.entries()) {
    const owner = `member-${layerOwner(index, count, run.planOwners) + 1}`;
    try {
      await claimIdea(hordeDir, owner, idea.id, { checkOverlap: false });
    } catch {
      // Leave the idea open if the claim fails.
    }
  }
}

interface ResumeOverrides {
  dashboard?: DashboardOption | undefined;
  noVerifier?: boolean | undefined;
  sauron?: boolean | undefined;
  untilStop?: boolean | undefined;
  budget?: number | undefined;
  contextCap?: number | undefined;
}

/**
 * Reconstruct launch args from the directory's most recent run so `--continue` relaunches it with
 * the same prompt and roster. The prior run's ledger stays in place, so the new run's members read
 * everything filed so far. Swarm runs are not supported yet (#106).
 */
export function resumeRunArgs(
  cwd: string,
  overrides: ResumeOverrides,
): { args: HordeRunArgs; planned: boolean } | { error: string } {
  const runsDir = hordePaths(path.join(cwd, ".horde")).runs;
  let ids: string[];
  try {
    ids = fs.readdirSync(runsDir).filter((name) => /^\d{8}-\d{6}/.test(name)).sort();
  } catch {
    return { error: "no previous run in this directory to continue" };
  }
  const latest = ids.at(-1);
  if (latest === undefined) return { error: "no previous run in this directory to continue" };
  if (/-h\d/.test(latest)) return { error: `the last run (${latest}) was a swarm; --continue does not yet support swarms` };
  type PersistedLaunch = { dashboard?: DashboardOption; untilStop?: boolean; budget?: number; contextCap?: number; memberModels?: Array<string | null> };
  let settings: { prompt?: unknown; roles?: unknown; launch?: PersistedLaunch };
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(runsDir, latest, "MANIFEST.json"), "utf-8")) as { settings?: typeof settings };
    settings = manifest.settings ?? {};
  } catch {
    return { error: `could not read the last run (${latest}) to continue it` };
  }
  const prompt = typeof settings.prompt === "string" ? settings.prompt : "";
  const roles = Array.isArray(settings.roles) ? settings.roles.map(String) : [];
  if (prompt === "" || roles.length === 0) return { error: `the last run (${latest}) has no recorded prompt to continue` };
  const count = roles.length;
  // Hold a resumed roster to the same bounds a fresh launch enforces, in case the manifest was hand-edited or corrupted.
  if (count < 1 || count > MAX_MEMBERS) return { error: `the last run (${latest}) records an out-of-range member count (${count})` };
  const verifierPresent = roles.some((role) => role.startsWith("You are the verifier"));
  const planned = roles.some((role, index) => role !== "" && !(index === count - 1 && verifierPresent));
  // Inherit the prior run's launch options (dashboard, budget, caps); an explicit flag on `--continue` wins.
  const prior = settings.launch ?? {};
  const dashboard = overrides.dashboard !== undefined ? overrides.dashboard : prior.dashboard;
  const untilStop = overrides.untilStop || prior.untilStop === true;
  const budget = overrides.budget !== undefined ? overrides.budget : prior.budget;
  const contextCap = overrides.contextCap !== undefined ? overrides.contextCap : prior.contextCap;
  const args: HordeRunArgs = {
    kind: "run",
    hordes: 1,
    count,
    prompt,
    ...((count >= 3 && !verifierPresent) || overrides.noVerifier ? { noVerifier: true } : {}),
    ...(dashboard !== undefined ? { dashboard } : {}),
    ...(overrides.sauron ? { sauron: true } : {}),
    ...(untilStop ? { untilStop: true } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(contextCap !== undefined ? { contextCap } : {}),
    // The roster includes each member's model: member-N of the continued run runs on what it ran on.
    ...(Array.isArray(prior.memberModels) && prior.memberModels.length === count
      ? { memberModels: prior.memberModels.map((entry) => (typeof entry === "string" ? entry : undefined)) }
      : {}),
  };
  return { args, planned };
}
