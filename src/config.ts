import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_MEMBERS } from "./args.js";
import type { HordeConfigArgs, HordeRunArgs } from "./args.js";

const TOP_KEYS = ["prompt", "promptFile", "count", "dashboard", "untilStop", "budget", "contextCap", "noVerifier", "members"];
const MEMBER_KEYS = ["model", "workstream"];

/** The launch a config file describes, or the reason the file cannot be launched. */
export type ConfigResult = { args: HordeRunArgs } | { error: string };

class ConfigError extends Error {}

function fail(message: string): never {
  throw new ConfigError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (key === "hordes") fail(`${where}: "hordes" is not supported; a config file describes one horde`);
    if (!allowed.includes(key)) fail(`${where}: unknown key "${key}"; allowed keys are ${allowed.join(", ")}`);
  }
}

function optionalFlag(config: Record<string, unknown>, key: string): boolean | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(`"${key}" must be true or false`);
  return value;
}

function positiveNumber(config: Record<string, unknown>, key: string, whole: boolean): number | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  const valid = typeof value === "number" && Number.isFinite(value) && value > 0 && (!whole || Number.isSafeInteger(value));
  if (!valid) fail(`"${key}" must be a positive ${whole ? "whole number" : "number"}`);
  return value as number;
}

function dashboardOption(config: Record<string, unknown>): HordeRunArgs["dashboard"] {
  const value = config.dashboard;
  if (value === undefined || value === false) return undefined;
  if (value === true) return {};
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535) return { port: value };
  return fail(`"dashboard" must be true, false or a port from 1 to 65535`);
}

function nonEmptyString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${what} must be a non-empty string`);
  return (value as string).trim();
}

interface MemberConfig {
  model?: string;
  workstream?: string;
}

function memberConfigs(config: Record<string, unknown>): MemberConfig[] {
  if (config.members === undefined) return [];
  if (!Array.isArray(config.members)) fail(`"members" must be an array; entry 1 configures member-1`);
  return (config.members as unknown[]).map((entry, index) => {
    const where = `members[${index}] (member-${index + 1})`;
    if (!isRecord(entry)) fail(`${where} must be an object; use {} for a member with no settings`);
    const member = entry as Record<string, unknown>;
    checkKeys(member, MEMBER_KEYS, where);
    const out: MemberConfig = {};
    if (member.model !== undefined) {
      out.model = nonEmptyString(member.model, `${where}: "model"`);
      if (!/^[^/\s]+\/\S+$/.test(out.model)) fail(`${where}: "model" must be provider/id, got "${out.model}"`);
    }
    if (member.workstream !== undefined) out.workstream = nonEmptyString(member.workstream, `${where}: "workstream"`);
    return out;
  });
}

function memberCount(config: Record<string, unknown>, members: MemberConfig[]): number {
  const count = positiveNumber(config, "count", true) ?? members.length;
  if (count === 0) fail(`set "count", or list the members in "members"`);
  if (count > MAX_MEMBERS) fail(`"count" must be at most ${MAX_MEMBERS}, got ${count}`);
  if (members.length > count) fail(`"members" has ${members.length} entries but "count" is ${count}`);
  return count;
}

function configPrompt(config: Record<string, unknown>, file: string, typed: string | undefined, workstreams: string[]): string {
  if (config.prompt !== undefined && config.promptFile !== undefined) fail(`give "prompt" or "promptFile", not both`);
  const inline = config.prompt === undefined ? undefined : nonEmptyString(config.prompt, `"prompt"`);
  if (typed !== undefined) return typed;
  if (inline !== undefined) return inline;
  if (config.promptFile !== undefined) {
    const promptFile = path.resolve(path.dirname(file), nonEmptyString(config.promptFile, `"promptFile"`));
    let text: string;
    try {
      text = fs.readFileSync(promptFile, "utf-8").trim();
    } catch (error) {
      return fail(`could not read promptFile ${promptFile} (${error instanceof Error ? error.message : String(error)})`);
    }
    if (text === "") fail(`promptFile ${promptFile} is empty`);
    return text;
  }
  // As with `plan`, the workstreams are the task when no prompt is given.
  if (workstreams.length > 0) return workstreams.join("; ");
  return fail(`no prompt: set "prompt" or "promptFile", give members a "workstream", or type the prompt after the flags`);
}

function buildArgs(config: Record<string, unknown>, file: string, cli: HordeConfigArgs): HordeRunArgs {
  checkKeys(config, TOP_KEYS, "config");
  const members = memberConfigs(config);
  const count = memberCount(config, members);
  const owners = members.flatMap((member, index) => (member.workstream === undefined ? [] : [index]));
  const plan = owners.map((index) => members[index]!.workstream!);
  const models = Array.from({ length: count }, (_, index) => members[index]?.model);
  const dashboard = cli.dashboard ?? dashboardOption(config);
  const budget = cli.budget ?? positiveNumber(config, "budget", false);
  const contextCap = cli.contextCap ?? positiveNumber(config, "contextCap", true);
  const args: HordeRunArgs = { kind: "run", hordes: 1, count, prompt: configPrompt(config, file, cli.prompt, plan) };
  if (plan.length > 0) Object.assign(args, { plan, planOwners: owners });
  if (models.some((model) => model !== undefined)) args.memberModels = models;
  if (dashboard) args.dashboard = dashboard;
  // Read both before the command line's flag can short-circuit them, so a wrong type is still refused.
  const noVerifier = optionalFlag(config, "noVerifier");
  const untilStop = optionalFlag(config, "untilStop");
  if (cli.noVerifier || noVerifier) args.noVerifier = true;
  if (cli.sauron) args.sauron = true;
  if (cli.untilStop || untilStop) args.untilStop = true;
  if (budget !== undefined) args.budget = budget;
  if (contextCap !== undefined) args.contextCap = contextCap;
  return args;
}

/**
 * Read a `--config` file into the launch it describes.
 *
 * The file is JSON. Its top-level keys mirror the launch flags (`prompt` or `promptFile`, `count`,
 * `dashboard`, `untilStop`, `budget`, `contextCap`, `noVerifier`), and `members` is an array whose
 * entry N configures member-N with a `model` (`provider/id`) and a `workstream`. A flag or prompt
 * given on the command line wins over the file. An unknown key is an error, so a typo cannot
 * silently launch a different run.
 *
 * Args:
 *   cwd: The directory a relative config path resolves against.
 *   cli: The parsed `--config` invocation, with any flags and prompt typed beside it.
 *
 * Returns:
 *   The run arguments, or an error naming the file and what is wrong in it.
 */
export function loadRunConfig(cwd: string, cli: HordeConfigArgs): ConfigResult {
  const file = path.resolve(cwd, cli.path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    return { error: `could not read config ${file} (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!isRecord(parsed)) return { error: `config ${file}: the file must hold one JSON object` };
  try {
    return { args: buildArgs(parsed, file, cli) };
  } catch (error) {
    if (error instanceof ConfigError) return { error: `config ${file}: ${error.message}` };
    throw error;
  }
}
