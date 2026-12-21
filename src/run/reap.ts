import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { oneLine } from "../format.js";
import type { CleanupStatus } from "../prompt.js";
import { isProcessAlive } from "../watchdog.js";

/** How long a reaped process gets to exit on SIGTERM before it is sent SIGKILL. */
const REAP_GRACE_MS = 2_000;
const REAP_POLL_MS = 100;

export interface MarkedProcess {
  pid: number;
  command: string;
}

export interface ReapResult {
  name: string;
  command: string;
  status: CleanupStatus;
  detail: string;
}

/**
 * The environment entries every member process of the run carries (`memberEnv`), and so every
 * process a member starts, `nohup` and `&` included. The run id alone is a timestamp two projects
 * can share, so the horde directory is part of the mark.
 */
function runMarks(runId: string, hordeDir: string): [string, string] {
  return [`PI_HORDE_RUN=${runId}`, `PI_HORDE_DIR=${hordeDir}`];
}

/** Linux: every readable `/proc/<pid>/environ`, which is the caller's own processes. */
function linuxMarked(marks: [string, string]): MarkedProcess[] {
  const found: MarkedProcess[] = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const env = fs.readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
      if (!marks.every((mark) => env.includes(mark))) continue;
      const command = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ").trim();
      found.push({ pid: Number(entry), command });
    } catch {
      // Exited while listing, or not ours: neither is a process to reap.
    }
  }
  return found;
}

/**
 * macOS: `ps -E` appends a process's environment to its command line for the caller's own
 * processes. System binaries hide theirs, so a member's `sleep` is not seen; interpreters and
 * servers, which are what members leave behind, are.
 */
function darwinMarked(marks: [string, string]): MarkedProcess[] {
  // `-x` adds the caller's processes with no controlling terminal, which is every detached one.
  const output = execFileSync("ps", ["-E", "-ww", "-x", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const found: MarkedProcess[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const text = ` ${match[2]} `;
    if (!marks.every((mark) => text.includes(` ${mark} `))) continue;
    // The environment follows the arguments; cut at the first NAME=value word for the display.
    const command = (match[2] ?? "").replace(/\s[A-Za-z_]\w*=[\s\S]*$/, "").trim();
    found.push({ pid: Number(match[1]), command });
  }
  return found;
}

/** Processes still carrying the run's mark, other than this one. Windows is not swept. */
export function markedProcesses(runId: string, hordeDir: string, platform: NodeJS.Platform = process.platform): MarkedProcess[] {
  const marks = runMarks(runId, hordeDir);
  const found = platform === "linux" ? linuxMarked(marks) : platform === "darwin" ? darwinMarked(marks) : [];
  return found.filter((p) => p.pid !== process.pid);
}

async function waitForExit(pids: number[], graceMs: number): Promise<number[]> {
  const deadline = Date.now() + graceMs;
  let alive = pids.filter(isProcessAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
    alive = alive.filter(isProcessAlive);
  }
  return alive;
}

function signal(pid: number, sig: NodeJS.Signals): string | undefined {
  try {
    process.kill(pid, sig);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? undefined : `${sig} failed: ${code ?? String(error)}`;
  }
}

/**
 * Stop what the run's members started and left running: a listener started with `nohup ... &`
 * outlives the member's bash command, so neither pi nor the member's exit reaches it. Runs after
 * the registered cleanup commands, which may stop a service more gracefully first.
 */
export async function reapRunProcesses(runId: string, hordeDir: string, graceMs = REAP_GRACE_MS): Promise<ReapResult[]> {
  const marked = markedProcesses(runId, hordeDir);
  if (marked.length === 0) return [];
  const errors = new Map<number, string>();
  for (const { pid } of marked) {
    const error = signal(pid, "SIGTERM");
    if (error) errors.set(pid, error);
  }
  const stubborn = await waitForExit(marked.map((p) => p.pid).filter((pid) => !errors.has(pid)), graceMs);
  for (const pid of stubborn) {
    const error = signal(pid, "SIGKILL");
    if (error) errors.set(pid, error);
  }
  const survivors = new Set(await waitForExit(stubborn, graceMs));
  return marked.map(({ pid, command }) => {
    const error = errors.get(pid);
    const failed = error !== undefined || survivors.has(pid);
    return {
      name: `member background process ${pid}`,
      command: oneLine(command, 160),
      status: failed ? "failed" : "ok",
      detail: failed ? error ?? "still running after SIGKILL" : stubborn.includes(pid) ? "stopped with SIGKILL" : "stopped",
    };
  });
}
