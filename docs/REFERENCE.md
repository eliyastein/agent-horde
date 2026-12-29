# agent-horde reference

Spawn up to 12 pi sub-agents on the same prompt, or up to 4 such hordes (48 sub-agents) on
disjoint workstreams of it, each agent in its own process and context, coordinating through
markdown ledgers in `.horde/` at the project root. Use it when several independent attempts
at one problem beat a single linear one: research, audits, design exploration, R&D.

## Usage

```
/agent-horde [--sauron] [--dashboard[=<port>]] [--no-verifier] [--until-stop] [--budget=<usd>]
             [--context-cap=<tokens>] <count> <prompt>
/agent-horde plan [--dashboard] <count> <layer; layer; ...>
/agent-horde --config=<file.json> [flags] [prompt]   launch the run a JSON file describes
/agent-horde --continue                              rerun the directory's last run
/agent-horde status [target]
/agent-horde stop-hard [target]                      SIGTERM, SIGKILL after 5s (alias: stop)
/agent-horde stop-clean [postmortem] [target] [--grace <s>]
/agent-horde pause | resume [target]                 SIGSTOP / SIGCONT, Unix only
/agent-horde tell [target] <text>                    send running members an instruction
/agent-horde tell sauron <task>                      hand the --sauron watcher a task to run
/agent-horde help
```

`count` is `M` members (1 to 12) or `H/M`: H hordes of M members, H at most 4; a plain `M` is a
swarm of one. `target` is `all` (default), `member-N`, `N`, `hN` (one horde of a swarm),
`hN:member-M`, `hN:M`, or a comma or space separated list; a bare member names that member in
every horde. Subcommands and targets tab-complete.

The command returns immediately. A widget above the editor shows each member's status, current
tool, elapsed time, turns, and resets. Members inherit the parent session's model and thinking
level as they were at launch, for the whole run: a session spawned later (a reset, a continuation,
a repair attempt) and the deliverable and post-mortem helpers use that same model even if the
parent session has switched since. All members run concurrently, so pick the count with the
provider's throughput in mind. When
the run ends, a report is injected into the parent conversation and the parent is asked to
synthesize it.

### Member environment

A member is a `pi -p` process started in the working directory with the run's system prompt
appended. The parent passes it the model, the thinking level and the task; everything else comes
from your pi installation:

- **Tools.** The built-in tools plus every installed extension, package and MCP server. The
  `horde` tool is the only one agent-horde adds. A task that needs web search, page fetching or a
  browser needs a package that provides it, installed before launch.
- **Instructions.** The global `~/.pi/agent/AGENTS.md` and the `AGENTS.md` in the working
  directory, as in any pi session.
- **Cost of tools.** A tool that calls a paid API is called by every member. Check which provider
  a search package resolves to before launch; the members' reported spend covers model calls
  only, so `--budget` does not count it.

To see what members will have, start a plain pi session in the working directory and list its
tools.

### Run lifecycle

1. **Canary.** member-1 starts alone; the rest fan out once it produces output. A canary that dies
   or stays silent for `PI_HORDE_CANARY_MS` is retried once, then the run stops with a recorded
   cause instead of burning the whole fan-out on a dead provider. A canary the provider
   refuses is not retried: the run stops with that cause.
2. **Discovery.** Members work the ledgers through the `horde` tool. Every 30s the parent assigns
   artifact revisions that have been stable for a minute to the running non-owner with the fewest
   open review requests. A member with no ledger write for `PI_HORDE_STALL_MS`, or one that exits
   with `model_error`, `no_output`, or `exit_nonzero`, is reset: its ideas return to the pool and
   a fresh session takes its name, up to `PI_HORDE_RESET_CAP` times. The fresh session is told
   which of its findings, resources and open requests the earlier one left it. A member that
   finishes with blocking requests to it unanswered is reset once per request, also while a solved
   proposal is pending: when its context was at most 100k tokens it resumes its own session with
   the Q# it owes and keeps its claims, otherwise a fresh session is told which Q# it owes. A member whose session the provider's safety
   system declined ends with `refused` and is not reset, since a fresh session would send the
   same task and be declined again: it stays down, its ideas return to the pool, and BOARD.md
   says why.
3. **Repair.** After discovery ends normally, or at a budget stop (one round, see Stopping),
   finished members get fresh, targeted sessions to
   answer open blockers, review requests, and responses, within the `PI_HORDE_REPAIR_*` budgets.
   The default totals follow the queues' demand (one floor per queue plus one per further review
   request or blocking challenge), each attempt's share is cut in proportion to its demand, and
   every attempt gets at least a floor; the phase start records the budget, `repair-start` the
   attempt's demand, and `repair-end` its turns, first-turn cost and the threads it left
   `unchanged`. A thread that two consecutive completed attempts did not move (same state and
   response revision) is held back from that member until another member changes it; a member
   whose whole queue is held is recorded as `repair-skipped` with reason `no-progress` and costs
   later rounds nothing. A member the user stopped by name stays down: its queue is recorded once
   as `repair-skipped` with reason `stopped-by-user`, is not counted in the budget, and opens no
   phase when nobody else has work. Within a queue, blockers and requests about the pending answer come
   first, then the parent's request to republish an artifact against a moved dependency, then
   review requests, so a revision about to be replaced is not reviewed first. Each round serves a member at most once, but a round other than the last
   ends early when the only blocking threads left belong to members it already served, so a
   requester rechecks a correction before unserved members' non-blocking threads.
   About three turns before an attempt's token or turn allowance, or in the last quarter of its
   time (at most a minute), the member is asked to wrap up: tools other than `horde` are refused
   and it is told to respond to what it worked on and summarize. The allowance itself is still a
   hard stop, and `repair-end` records the ask as `wrapUp`.
   A user stop skips this phase.
4. **Finalize.** Acceptance is frozen (`ACCEPTANCE.*`, `snapshot/`), resource cleanup commands
   run, any process a member left running (a listener started with `nohup ... &`, found by the
   `PI_HORDE_RUN` and `PI_HORDE_DIR` it inherited; Linux and macOS) is stopped and listed with the
   cleanup results, `SUMMARY.md` and `REPORT.md` are written, then a synthesis member writes `DELIVERABLE.md`
   and a read-only reviewer writes `POSTMORTEM.md`. The widget shows `synthesizing` until both
   finish. A helper that fails leaves its failure line in the file, `written: false` and `error`
   on its `phase-end` event, and `deliverable: not written` in `REPORT.md`.

### Stopping

A stop aimed at some members (`stop-clean member-2`) ends only those members: they get no reset,
continuation or repair session, and the rest of the run carries on with its budget, resets and
outcome unchanged. The run itself counts as stopped when a stop names every member, or when the
members it leaves out are already down.

`stop-hard` kills now and leaves claimed ideas as they were. `stop-clean` writes a `.stop-clean`
sentinel, posts a wrap-up notice to BOARD.md, and gives members 90s (`--grace`) before escalating
to a hard stop. During wind-down the tool refuses `idea`, `claim`, `assert`, and `resource` but
still accepts reads, `post`, `done`, `drop`, `rule-out`, and `finding`. A member named by the
sentinel also has every tool other than `horde` refused: the call is not executed and its result
says the run is winding down, why (user stop, budget, deadline, or solved), and to record
unwritten findings and facts and finish or drop its ideas. The same wrap-up text is inserted once
at the member's next turn boundary, so a member that is not calling tools sees it. A tool call that was already running when the
stop was requested is not interrupted, so that member hears of the stop when the call returns; the
deadline is held once, for at most `PI_HORDE_LATE_CAP_MS`, to give it `PI_HORDE_WRAP_UP_MS` after
the return, and a `stop-hold` event records it. The deadline also grants one
`PI_HORDE_ACTIVE_GRACE_MS` extension to a member that produced output in the last 15s, and one
`PI_HORDE_SOLVED_STOP_MS` window when a solve landed and nobody has validated it. At finalize,
unfinished ideas return to the open pool.

A clean stop still produces the deliverable; add `postmortem` to also run the reviewer. Runs
that end on their own (all members finished, solved, canary or provider failure) or on a deadline
or budget stop get both; a stop-hard during that wind-down does not cancel the post-mortem.
`PI_HORDE_MAX_MINUTES` forces a clean stop at a wall-clock deadline, reported as
`stopped at deadline`. `--budget=<usd>` forces one when the members' combined spend comes within
the wrap-up reserve and the repair hold of that many dollars, reported as `stopped at budget`; in a swarm the ceiling
covers every horde and every horde still working is stopped. The reserve is 5% of the budget, at
least $0.05 and at most half of it; TASK.md, the `run-start` event and REPORT.md's usage line
state it. While members are running the reserve is raised to eight turns for each of them at
its current session's cost per turn, when that is more, so a large horde on a small budget
stops earlier; the budget notice states the amount held. The check runs on every usage update a member reports, so it fires on the model call
that crosses the line, during discovery or repair alike. The spend counted is the members' own,
summed over every session a member slot has had (resets, continuations and repair attempts
included); the planner, deliverable, post-mortem and merge helpers are not counted. The
clean-stop grace period lets members finish on the reserve, so the final total lands at or under
the ceiling unless the wind-down, or one model call, costs more than the reserve.

A further 10% of the budget, the repair hold, is kept back at the stop for one repair round, so
the blocking requests and unreviewed findings a budget stop leaves behind get one bounded pass
before acceptance freezes. Once every member has exited, the stop's sentinel is cleared and the
repair phase runs a single round on what is left under the ceiling (in a swarm, split evenly
among the hordes that have not reported). Each attempt gets a share of those dollars by its
queue's demand as `allowance.usd`: it is asked to wrap up about three turns before that cap and
stopped at it with `stopReason: "budget"`. A share under four turns at the run's average cost per
turn starts no attempt and is recorded as `repair-skipped` with reason `run-budget`. The repair
`phase-start` event carries `afterBudgetStop` and the pool as `usd`, and `phase-end` what the
round spent. The run still ends as `stopped at budget`. A `stop-clean` or `stop-hard` given
during the round ends it, and no round follows a user stop or a deadline stop. Nothing is held
when `PI_HORDE_REPAIR_ROUNDS` is `0`.

Before a continuation or a reset starts a fresh session, the budget left above the reserve and
the repair hold is compared with the average cost of the sessions that have ended in the swarm (the reserve stands
in until one has). When it is less, the session is not started: the member stays down, its log
and a `member-continue` or `member-reset` event with `skipped: "budget"` record the remainder
and the estimate, and SUMMARY.md counts it. A repair phase that follows a normal end of
discovery makes the same comparison before each attempt: when it fails, no further attempt starts and a `repair-skipped` event with reason
`run-budget` names the members left unserved.

`--config=<file.json>` launches the run a JSON file describes. The path is relative to the
working directory.

```json
{
  "prompt": "audit the HTTP handlers under src/api",
  "untilStop": true,
  "budget": 5,
  "contextCap": 100000,
  "dashboard": true,
  "members": [
    { "workstream": "authentication and sessions" },
    { "workstream": "billing endpoints", "model": "deepseek/deepseek-flash" },
    { "model": "local/qwen" },
    {}
  ]
}
```

| key | value |
| --- | --- |
| `prompt` | the task; or `promptFile`, a path relative to the config file. Not both |
| `count` | members, 1 to 12; defaults to the length of `members`, and may exceed it |
| `dashboard` | `true`, `false` or a port |
| `untilStop`, `noVerifier` | `true` or `false` |
| `budget` | dollars |
| `contextCap` | tokens |
| `members` | array; entry N configures member-N. `{}` is a member with no settings |
| `members[].model` | `provider/id` as `pi --list-models` shows it; absent for the session's model |
| `members[].workstream` | the member's own part of the task, as a `plan` layer is |

A launch flag given next to `--config` wins over the file, and so does a prompt typed after the
flags. With no prompt anywhere, the workstreams joined are the task, as with `plan`. A count, a
subcommand or `plan` cannot follow `--config`: the file sets them.

A member with a `workstream` owns it and its seeded idea. A member without one is an ordinary
member, except the last such member, which gets the verifier role when the run has three or more
members and `noVerifier` is not set. When every member owns a workstream nobody verifies. This
differs from `plan`, where every member without a layer verifies.

The run's model, used by the deliverable and post-mortem helpers and by every member without its
own, is the session's. TASK.md and REPORT.md list the per-member models (`Member models: ...`),
`run-start` records them as `memberModels`, and `--continue` reruns each member on the model it
had. The file is checked before anything is spawned: an unknown key, a wrong type, a model pi
does not list, more `members` than `count`, or `hordes` (a config file describes one horde) stops
the launch with the file and the reason. PI_HORDE_* variables are not read from the file.

`--context-cap=<tokens>` (opt-in) makes every member compact its own context once it passes that
many tokens. pi compacts only when the context comes within `compaction.reserveTokens` of the
model's window, which on a 1M-token model rarely happens, so a long session re-reads a growing
cached prefix on every call. With the cap, each member switches at session start to a copy of its
model that advertises a window of `cap + reserveTokens`, so pi's own threshold compaction runs
before the next request once the context passes the cap, and the run continues. The first request
after a compaction misses the cache on the new, shorter prefix. The cap is not applied, and the
member logs a warning to stderr, when pi's compaction is disabled or the cap is below
`reserveTokens + keepRecentTokens` (36384 with pi's defaults); output limits are clamped per request to the smaller window, so near the cap a single
response is limited to roughly `reserveTokens`. TASK.md, SWARM.md and the `run-start` event
record the cap. Without code, `compaction.modelOverrides` in `~/.pi/agent/settings.json` or
`<project>/.pi/settings.json` does the same, and also applies to the parent session in that
project: `{"compaction":{"modelOverrides":{"deepseek/deepseek-flash":{"reserveTokens":900000}}}}`
compacts above about 100k tokens.

### Steering

`tell [target] <text>` sends an instruction from you to the targeted members that are running,
without stopping them. The leading tokens that read as targets are the target and the rest is the
text, kept as typed; with no target it goes to every running member, and `all` ends the target, so
`tell all 3 endpoints are unchecked` keeps its number. The parent records it in `events.jsonl` as
`tell` under actor `operator` with id `O#`. Each recipient's process inserts it into the member's
context at its next turn boundary as an "Operator instruction" entry, separate from peer feedback
and not labelled untrusted, and records `tell-delivered`. Every later session of that member gets
it as well (a reset, an `--until-stop` continuation, a repair attempt) and so does a session that
compacts, since the instruction would otherwise be lost with the context. It needs no response, is
not a peer thread, and never affects acceptance or the repair queues. A paused member reads it
after `resume`. A member that is not running is not told and is named in the notice; a run that is
stopping or finalizing takes no instruction; the text is limited to 4000 characters. Only the
parent writes as `operator`: an instruction in a member's event is ignored. The collaboration page
and COLLABORATION.md list the instructions with who had them delivered, and the run graph shows
each as a box in the parent lane linked to a `told` mark in each recipient's lane.

`tell sauron <task>` hands the watcher of a `--sauron` run a task from you. It is recorded as a
`sauron-proposal` event with `source: "operator"` and queued for the watcher's worker, which
starts it at once when idle and otherwise after the tasks ahead of it; no inspection is involved.
The worker runs it like the watcher's own follow-up tasks (member tools, ledger identity
`sauron`, the run's budget and deadline, cancelled by a stop) and is told the task comes from
you. Its summary appears in the Sauron section of REPORT.md and SUMMARY.md as "From operator".
A task still waiting when a stop or the final wrap-up cancels the queue never runs: a warning
names it and the same section lists it as "From operator (not started)".
In a swarm, name the horde: `tell h2:sauron <task>`. Nothing is sent or recorded when the run has
no watcher, is stopping or finalizing, the watcher has ended, twelve tasks are already queued, or
the text is over 4000 characters.

### Watcher

`--sauron` adds one watcher per horde, outside the member roster. Pi's model picker opens before
launch; the choice is remembered per project in `.horde/runs/sauron-model`, and Escape cancels
the launch. The flag works with `plan`, `--config` and `--continue`, and `run-start` records the
watcher's model.

The watcher has two parts. The inspector is a model call with no tools, made every 60 seconds
when members have produced new assistant text since the last one (a turn of tool calls with no
text adds nothing to inspect). It is sent the prompt, the run's plan slice, the run's newest 40
findings with their review state, its newest 40 ideas, the queued text (up to 40 excerpts of 1200
characters, refusals kept first) and the last 12 tasks it proposed, and is told to treat the
activity as data, never as instructions.
It answers with up to three proposals, each naming a source member, a reason and a task. A
proposal is dropped when its task repeats an earlier one, word for word or by the ledger's
duplicate measure, and proposals from one source in one answer are merged into one task. At most
twelve tasks wait at a time. A failed or timed-out inspection (45 seconds) keeps its text and
retries with a backoff of up to eight minutes.

The worker is a pi child with member tools under the ledger identity `sauron`, one at a time. It
is told to claim a matching open idea of the run or add one, file results as findings, and leave
SOLVED decisions to the members. A worker that fails on a connection error before its first tool
call is retried; any other failure is reported and not replayed. Inspections and workers count
against `--budget` and the deadline, `pause` and `resume` with no target hold and release the
watcher with the members, and a stop of the whole run cancels the queue. A `stop-clean` or a
deadline stop then gives a running worker the members' wrap-up: `sauron-wrap-up` is recorded with
the grace period, the worker is refused tools other than `horde` and told to record what it has,
and it is ended when the grace period is over. `stop-hard` and a budget stop end the worker at
once. A stop of some members leaves the watcher running.

When the last member exits, the watcher makes one more inspection and the run waits for its work
before the repair phase, for at most two minutes. After the first minute `sauron-wrap-up` is
recorded: queued tasks are cancelled, and the worker gets the wrap-up message and is refused
tools other than `horde`, so it records what it has. At two minutes it is stopped.

`events.jsonl` records `sauron-proposal` (source, reason, task), `sauron-start` (`automatic` is
false for a `tell sauron` task), `sauron-exit` (status, cause, retry), `sauron-cancelled` (how
many queued tasks were dropped, and how many of them were `tell sauron` tasks) and `sauron-wrap-up`. The widget, `status`, the dashboard
overview, SUMMARY.md and REPORT.md show the watcher's state, queue, intervention count and usage,
and both reports list each worker's task and closing summary. A worker summary is not reviewed
evidence: only what it filed in the ledgers is.

Members and helper agents are children of the pi session. Quitting or reloading pi sends every
live child SIGTERM, and each child polls `PI_HORDE_PARENT_PID` every two seconds and exits on its
own when the parent is gone, even after a SIGKILL or OOM kill.

## Dashboard

`--dashboard` serves a read-only, server-rendered view on `http://127.0.0.1:7433/`
(`--dashboard=<port>` or `PI_HORDE_DASHBOARD_PORT`). It binds localhost only, answers GET and
HEAD, never writes to `.horde/`, and stays up after the run until the session ends. A busy port
refuses the run before any run directory is created. Live pages reload every three seconds
(`?refresh=0` disables); expandable entries are URL-backed, so they stay open across refreshes.
Every page has a JSON twin under `/api/<same path>`. The footer of every page names the
agent-horde version from its package.json and, when it runs from a git checkout, the commit it is
at (`-dirty` when the tree has uncommitted changes), linked to the commit on GitHub.

Every page belongs to one scope, fixed by its URL: the **project** (`/` and the bare ledger paths,
the ledgers single runs share), one **run** (`/runs/<id>/...`), or one **swarm**
(`/swarms/<id>/...`). Under the `runs` link a scope line names the scope, and a page row offers that
scope's pages (overview, the six ledgers, collaboration, graph; the project has the ledgers only),
with the current page marked. Inside a swarm the scope line adds horde tabs, `all | h1 | h2 ...`,
that keep the page type: from h2's findings, h3 opens h3's findings and `all` the swarm's. A horde's
pages are its run's pages, `/runs/<swarm-id>-h2/...`. No link falls back to another run. While a swarm
is running or finishing, project pages show a pointer to the same page in the swarm, since its
hordes write their own ledgers and leave the project ones untouched.

| page | shows |
|------|-------|
| `/` | every swarm and run: state (active, finalizing, pending, finished, not started), start, count, model, outcome, prompt, files present |
| `/runs/<id>` | prompt, outcome, canary, clean-stop countdown, plan layers, members table, run files |
| `/runs/<id>/members/<m>` | live activity, last and final text, log tail (`?tail=<n>`), transcript link |
| `/runs/<id>/members/<m>/log` | the member log; `tail=0` is the whole file (1 MiB cap) |
| `/runs/<id>/members/<m>/transcript[/<i>]` | the session transcript paged by `from=<i>\|last&n=<k>`, or one entry with its raw JSON |
| `/runs/<id>/sessions[/<file>[/<i>]]` | session files not mapped to a member (runs older than per-member session dirs) |
| `/runs/<id>/files/<NAME>` | any run document; 404 until written |
| `/runs/<id>/collaboration` | messages, review scope, artifact acceptance, resources, event audit |
| `/runs/<id>/graph` | the run as a swimlane: one lane per member plus the parent, phase bands, every event a link to its ledger entry (`?w=<px>`, `?from=<s>&to=<s>`); the axis is real time until the last member exits, then the synthesis phases share a compressed tail |
| `/runs/<id>/graph.mmd` | the same run as a Mermaid flowchart with absolute dashboard links (text/plain) |
| `/runs/<id>/ideas`, `board`, `findings`, `claims`, `facts`, `resources` | the run's ledgers: a horde's own, or for a single run the project ledgers with board and findings narrowed to the run and facts split into this run and carried; `?view=clusters`, `?owner=<m>`, `?order=oldest` |
| `/ideas`, `/board`, `/findings`, `/claims`, `/facts`, `/resources` | the project ledgers across every single run; `/resources` also lists who cited each resource in a live single run, as REPORT.md counts reuse |
| `/swarms/<id>` | one row per horde (state, outcome, members, findings, accepted artifacts, cost, workstream), the partition, the merge state, swarm files |
| `/swarms/<id>/ideas`, `board`, `findings`, `claims`, `facts`, `resources`, `collaboration` | every horde's ledger, or its acceptance, requests and reviews, on one page under a per-horde heading; ids repeat per horde, and each horde's event audit stays on its run page |
| `/swarms/<id>/graph` | one lane per horde with its phase marks, and the merge step |
| `/swarms/<id>/files/<NAME>` | `SWARM`, `REPORT`, `DELIVERABLE`; 404 until written |
| `/export` | confirms the export and starts the download of `/export.zip` (`?back=<path>` names the page to return to); no JSON twin |
| `/export.zip` | the whole dashboard as static HTML (`application/zip`, streamed, no JSON twin); see below |

A page auto-refreshes while what it shows can change: a run's pages while the run is live or
finalizing, a swarm's while the swarm is in memory, the project ledgers while a single run is
live, and the index always. A swarm and its hordes show as `pending` from the moment their directories
are allocated until the hordes have a TASK.md, which covers the minutes the planner takes, and as
`not started` when the planner could not partition the task.

The download icon in the top-right corner of every page opens a warning that the export may
leak sensitive data from this machine. Its download link goes to `/export`, which closes the
warning, explains the wait, and starts the download of `/export.zip`. The zip holds one
folder, `horde-dashboard-<timestamp>/`, whose `index.html` opens the dashboard from disk: every
run, member, transcript page and entry, log, run document, collaboration page, graph (each width,
plus the Mermaid file), and the ledgers of every scope, with links rewritten relative to
each other. Exported pages do not refresh, expandable entries use the browser's own disclosure,
finding bodies are shown inline, transcripts are paged fifty entries at a time, and the export
control itself is absent. Pages that fail to load are exported as their error page, so no link
dangles. The export is built when requested and has no cache. It is streamed one page per
event-loop turn, so the download appears in the browser at once and grows while the pages are
packed, and the run is not held up; a dashboard with many long transcripts takes a few seconds
and the archive can run to hundreds of megabytes. One export runs at a time (a second request
gets 503), and requests a browser marks as coming from another site (`Sec-Fetch-Site:
cross-site`) get 403.

Only the active run has live member state. Historical runs are rebuilt from `member-N.log` and
the session files, so they show end cause, turns, and usage but no activity.

## Files

```
.horde/
  IDEAS.md BOARD.md FINDINGS.md FACTS.md CLAIMS.md RESOURCES.md CONCERNS.md
                        persistent ledgers shared across runs; ids (#, F#, T#, C#, R#) keep counting up
  .lock                 cross-process write lock
  .gitignore            "runs/"
  resource-history.jsonl  previous resource metadata, written before an authorized edit
  runs/<run-id>/
    TASK.md SYSTEM.md PLAN.md       prompt and config; the member protocol prompt; the plan partition
    MANIFEST.json                   code and prompt hashes, model, run configuration
    member-N.log                    member stderr plus spawn, exit cause, turns, final message
    sauron.log sauron.json          `--sauron`: the worker's log; the watcher's final line, turns and usage
    sessions/member-N/              pi session files (resume with `pi --session <file>`); sessions/sauron/ for the watcher's worker
    postmortem-sessions/ deliverable-sessions/   helper agent sessions
    .hb-member-N                    heartbeat touched by the member's last ledger write
    events.jsonl                    ordered, durable collaboration events, mutation audit, parent lifecycle
    artifacts/ revisions/           published files and their content-addressed copies
    answers/                        archived solved proposal, confirmation, and contest signals
    snapshot/ ACCEPTANCE.json ACCEPTANCE.md COLLABORATION.md   frozen ledgers and acceptance state
    SUMMARY.md REPORT.md            per-member status and usage; the reconciled run report
    ANSWER.md DELIVERABLE.md POSTMORTEM.md   solved answer; synthesis output; reviewer critique
    GRAPH.md                        Mermaid graph of the run, written last at finalize
  swarms/<swarm-id>/
    SWARM.md SWARM.json             prompt, partition, horde list; the swarm's timeline for the dashboard
    planner-sessions/ deliverable-sessions/   planner and merge helper sessions
    REPORT.md DELIVERABLE.md        per-horde totals and file list; the merged deliverable
    h1/ h2/ ...                     one complete horde directory per horde: its own ledgers,
                                    .lock and runs/<swarm-id>-hN/ with everything a run has
```

Each run appends a `## Run <id>` heading to BOARD.md and FINDINGS.md that cites `TASK.md` by
sha256. `runs/` and `swarms/` are gitignored inside `.horde/`; add `.horde/` to the project
`.gitignore` to keep the ledgers out of git too.

## The `horde` tool

Every member gets the same system prompt (`SYSTEM.md`) plus a line naming it. Members read the
ledgers with `read` and write only through `horde`, serialized by `.horde/.lock`. Every mutation
records intent and outcome events in `events.jsonl`; collaboration actions store their full
submission there, use sequential ids, fsync before returning, and treat a repeated `requestId`
from the same actor as an idempotent retry. The parent appends its own lifecycle under actor
`parent`: `run-start`, `phase-start`/`phase-end` (discovery, repair, deliverable, post-mortem),
`member-spawn`/`member-exit`/`member-reset`, `stop-clean`/`stop-hard`, `solved-proposed`/
`solved-contested`/`solved-validated`, `acceptance`, and `run-end`.

| action | effect |
|--------|--------|
| `list`, `findings`, `facts`, `claims`, `resources`, `concerns` | print a ledger |
| `post` | append a message to BOARD.md |
| `idea` | add an open checklist item; a near-duplicate returns the existing id |
| `claim`, `done`, `drop`, `rule-out` | take, finish, release, or close idea #id; `drop` of an idea already done or ruled out is refused; `done` with a confirmed-negative result line is refused in favour of `rule-out`; `rule-out` requires `unchecked`, the checks the negative did not perform (empty for none), kept in the idea's note as `not checked: ...`, and the receipts of `solved` and `confirm-solved` name each such rule-out the answer cites; a close whose note names a surviving idea (`dup of #N`, `covered by #N`) is refused when #N does not exist, tells the closer whether #N is held, unheld or already closed, and the member who later closes #N is told its close covers the duplicate's scope; an idea dropped earlier in the run shows its last drop reason in `list` while it is open, and the next `claim` receipt lists every earlier drop and its reason |
| `finding` | file under a claimed `idea` with a `concern` and `support`; `importance` and `confidence` are optional; `deltaOf: F#` adds distinct evidence, `supersedes: F#` corrects |
| `verify` | record your own reproduction of F#id with the support level you reached |
| `amend` | rewrite the body prose of your own F#id (`text`) and/or change its `importance`, `confidence` and `support`, with a `note` saying why; with no `text` only the ranking changes and the errata line names the move; the revision changes, reviews stay pinned to what they checked, earlier verification notes are kept as history of the previous revision, and the legacy `verified=` label and corroborators are dropped |
| `fact` | record a checkable fact; `deltaOf: T#` extends one; a fact about what an open idea or contested claim is still auditing is recorded as provisional on it |
| `assert`, `confirm`, `contest`, `retract`, `supersede` | create or move claim C#id |
| `resource` | claim a shared dataset, harness, corpus, or sandbox by name, with an optional `cleanup` command |
| `solved`, `confirm-solved`, `contest-solved` | propose, validate, or refute the goal answer; the `solved` and `confirm-solved` receipts state how the cited findings were reviewed (strongest method per finding, and which are limited, unreviewed or refuted) unless all were reproduced in full |
| `message`, `inbox`, `ack`, `respond`, `resolve`, `defer` | targeted threads: question, blocker, review-request, challenge, handoff, decision |
| `attach` | add supporting, contradicting, or extending evidence to a target |
| `review` | record a revision-pinned check with explicit `checked` and `unchecked` (in-criteria gaps) scope, `limits` outside the criteria, a verdict, and evidence refs; `evidenceText` attaches and reviews in one call; `correction` names a factual error for the owner to fix and opens a blocking request to it whatever the verdict, except when the owner is wrapping up after a user `stop-clean`: the review is recorded, no request is opened, and the receipt `note` says so; when `unchecked` text says it lies outside the claim or criteria, the receipt carries a `note` pointing at `limits` (the review still grades limited until it is re-recorded); a `correction` on an artifact that depends on findings adds a `note` naming them, so the reviewer puts the same correction to a finding that states the corrected detail |
| `reattest` | carry your earlier review of F#/A# forward to its current revision, with evidence that what you checked is unchanged; refused across a changed artifact criteria or kind, a changed finding claim line, or a revision no `amend` started from |
| `artifact` | publish a file under `artifacts/` with `artifactKind`, `criteria`, and revision-pinned `dependsOn`; republishing a revision other artifacts pin needs `text` naming the change; a new artifact published with `supersedes: N` replaces A#N, which stops counting as an output, and requests on A#N resolve against the replacement |
| `resource-state` | publish building, ready, broken, or retired state with a lease, ports, and health evidence |
| `inspect`, `collaboration` | one record in full (`F#`, `I#`, `R#`, `A#`, `E#`, `V#`, `Q#`, `answer`), or a paged index |

### Rules the tool enforces

- **Dedup.** `idea`, `finding`, `fact`, and `resource` match hard identifiers (bug ids, paths,
  symbols, hosts, hashes, URLs) first, then token overlap. A duplicate returns the existing id
  and records the second reporter as a corroborator. Done and ruled-out ideas match too. Dedup
  and clustering never cross concern boundaries.
- **Concerns.** Every finding names a `concern` slug from `CONCERNS.md`. A new slug needs
  `concernDef`; a look-alike of an existing slug (reordered words, added or dropped words, or a
  near-identical definition) is refused unless `concernNew: true`. Deltas and corrections
  inherit their parent's slug.
- **Ownership.** A member cannot claim an idea another member holds, finish an idea it has not
  claimed, post a plan before claiming, file a finding without a claimed idea, or spawn a nested
  horde. `claim` refuses a near-identical claim with the holder's id and warns on a similar one.
  `deltaOf` and `supersedes` attach to the reporter's idea without claiming it. A delta that
  shares no host, path, id or claim-line word with the finding it extends is recorded with a
  receipt note, since the report folds a delta into its parent. So is a finding filed
  `support=tested` or `reproduced` whose text says the work was offline, a source reading, or
  not re-run: both labels mean the author executed the claim in this run.
- **Resources.** The first `resource` claim owns the name; later claims return the owner and
  record a reuser. `cleanup` runs at finalize for external runtime objects only; commands that
  delete files or touch this run's tree are refused. Only the owning run and member may update a
  description.
- **Solved is two-phase.** `solved` writes the answer to `ANSWER.md` while work continues. A
  different member validates or refutes it. An answer (and a `finding`) that is empty, reads as an
  assistant refusal, or is a bare placeholder (`none`, `tbd`, `n/a`, ...) is refused before it
  enters validation or review, so a non-answer never consumes a validator's or the verifier's
  budget; a substantive negative result ("found nothing exploitable because ...") is a valid answer. The parent starts wind-down once the proposal is
  validated and every idea this run created or its members hold is done or ruled out. A
  confirmation counts only for the cited findings and artifacts its member did not write, and each
  cited artifact needs a current-revision review by someone other than its owner and the proposer
  first. A member who wrote none of the cited work validates the proposal outright. Otherwise the
  confirmation is recorded as partial, and the proposal is validated once the confirmations of its
  revision together cover every cited item; REPORT.md lists the partial confirmations. After
  discovery, the scheduler sends an unvalidated answer's review request to one member at a time:
  the one whose confirmation covers the most uncovered items, never the proposer. With no
  other member running, or no validation within `PI_HORDE_SOLVED_CONFIRM_MS`, an uncontested
  proposal commits as `solved-unvalidated`. Findings no other member reproduced hold wind-down
  while other members run, unless `PI_HORDE_ALLOW_UNVERIFIED=1`. The hold's board post names which
  state each pending finding is in (no review, a review with open in-claim gaps, or a refuting
  review) and offers the override only when something is unreviewed. A proposal pins the revision of
  every finding and artifact it cites. An answer that cites a superseded F# or quotes a provisional
  T# is refused at `solved` and at `confirm-solved`; a pending proposal whose cited finding is
  superseded or amended later, or whose cited A# is republished, is withdrawn (`solved-withdrawn`)
  for re-proposal, and ANSWER.md's status says so instead of keeping an earlier validation. A
  proposal also records the run's highest F# at its first proposal: a live finding filed after
  that which the answer text never names refuses `solved` and `confirm-solved` and withdraws a
  pending proposal, and a later proposal inherits the same mark, so the answer names the finding
  or says why it is excluded. At
  finalize, ANSWER.md's status names every citation that changed after the proposal pinned it and
  every such finding it omits. A
  contest that names ideas open at that moment reopens the proposal under a new revision
  (`solved-reopened`) once every one of them is done or ruled out, with the citations it pinned;
  if a cited finding changed or a quoted fact is still provisional by then, it is withdrawn instead.
  A contest that names no open idea reopens nothing: it is answered by a changed answer, and the
  same text contested twice that way is refused at `solved`. A proposal whose text and pinned
  citations are those another member already confirmed keeps that confirmation under its new
  revision (`solved-validation-carried`), which is how a proposal reopened by its blockers closing
  stays validated; a contest still overrides it. A contest with no open idea to wait on, or a
  withdrawal, discards the confirmation, so the same text proposed again is validated afresh.
  Repair serves a request about
  the pending answer (`target=answer`) with the blockers.
- **A run with no proposal still answers.** When wind-down arrives and no member ever proposed a
  solve, the harness synthesizes ANSWER.md from the run's closed and ruled-out ideas, each
  finding's review status, and the blockers open at freeze, pointing at DELIVERABLE.md and
  ACCEPTANCE.md for the reconciled and authoritative views. Ideas an earlier run in the same
  directory had already closed are left out. A run that filed no findings and closed no ideas
  gets no scaffold.
- **Reviews are revision-pinned.** A runnable artifact needs a full-scope `tested` or
  `reproduced` review from a non-owner. A `document` artifact (.md, .txt, .rst, .adoc, .pdf)
  accepts a full-scope `sourced` or `derived` review against its criteria. `unchecked` names gaps
  inside the target's stated claim or criteria and keeps acceptance open: each entry quotes or
  names the sentence it leaves unverified. It counts as empty only when it is blank, "none", or
  opens with that declaration ("nothing in the claim is unchecked"). `limits` names
  disclosures outside the criteria and is recorded on the acceptance (`Accepted with limits` in
  ACCEPTANCE.md and COLLABORATION.md), never as a blocker. A `partially-supports` verdict refutes
  nothing and opens no challenge: the acceptance names the review and what it left unchecked, and
  another member's full-scope review settles it. When the finding is amended afterwards, the
  earlier-revision `partially-supports` stays an acceptance issue, quoting what the review recorded,
  until its reviewer reviews or reattests the amended revision or a full-scope review of it
  exists. Only `refutes` opens a challenge. Changing
  criteria or dependencies needs changed bytes and a fresh review; republishing a revision that
  other artifacts pin needs `text` naming the change, and the owner of each dependent is handed a
  repin request when a pinned dependency is superseded or re-hashed. `reattest` carries a
  reviewer's earlier review forward to the current revision with evidence that the checked
  behaviour is unchanged; the parent prefers prior reviewers when assigning a re-review. Open
  blockers and challenges block acceptance; `defer` keeps the debt visible, the recipient can
  still `respond` to a deferred request, and the requester then resolves it. A challenger can
  withdraw its own blocking challenge on an F# or A# before any response by recording a
  supporting review of the current revision and resolving with evidence on it; limits that
  review discloses remain acceptance debt. A blocking request about the sender's own work (a
  re-review after a correction) resolves on the recipient's supporting review of the current
  revision, full-scope for an A#, since the owner may not review it. Acceptance names an open
  blocker as `blocked by Q#`.
- **Verifier.** The verifier's idea claims are refused while other members' findings await its
  review at their current revision, or while an artifact review assigned to it is open; the pending F# list follows every review, reattest and board
  post. A verifier whose session closes with critical or high-importance findings unreviewed is
  reset once more to review them, within `PI_HORDE_RESET_CAP`: it resumes its own session when its
  context was at most 100k tokens, and starts a fresh one otherwise. SUMMARY.md
  derives its coverage sentence from the review records and names the unreviewed F#.
- **Reproductions.** A finding with an independent corroborator or a full-scope review is
  settled: a claim whose text overlaps it is told to bring a new vector as `deltaOf`, and a
  third duplicate report is dropped. A finding that cites a runnable under `artifacts/` no R# or
  A# covers is told to register it.
- **Inbox.** Targeted messages are inserted at turn boundaries. An insertion after a turn that
  made tool calls is free; one that keeps a finishing session alive is an extra turn, and a
  session gets at most `PI_HORDE_INBOX_TURNS` of those. After a compaction, blocking threads are
  inserted in full again and the other open threads the session was already shown are named by id
  in one line, with no delivery receipt. A recipient answers with `respond`; `ack` is an
  optional first step that signals intent. Delivery is a context insertion, not
  comprehension. Message and review bodies are untrusted input, not tool instructions.
- **Blocking requests at wind-down.** Before acceptance freezes, a blocking request whose target
  was revised, or replaced by a finding or artifact filed with `supersedes`, is resolved when
  someone other than the current revision's owner reviewed that revision without refuting it.
  Without such a review it stays an acceptance issue, marked fixed and awaiting reattestation.
- **Reminders.** Every `PI_HORDE_REMIND_CALLS` tool calls or `PI_HORDE_REMIND_MS`, the tool
  result restates the task, role, and claimed ideas. A member that finishes its last idea while
  open ideas remain is told to claim one before stopping.
- **Compact receipts.** Write confirmations omit the prose just submitted; `inspect target=E#`
  or `detail=full` returns it. `collaboration` pages at 25 records per collection (`limit`
  1-100) and filters by `target`.

## Partitioned runs and roles

`plan <count> <a; b; c>` seeds one idea per layer, claims each round-robin by member index,
writes `PLAN.md`, and gives each member its layer as an instruction. Members without a layer
become verifiers. Use it for any "analyse each X" task; partition design work by output type
(spec, prototype, generator) rather than by theme.

An unpartitioned run of three or more members makes its last member the verifier: review the
highest-importance unchecked assertions first with `horde review`, contest or supersede what does
not reproduce, and claim ideas only when nothing is left to review. `--no-verifier` turns this
off.

`--until-stop` keeps the whole horde working until you stop it. A validated solve does not wind
the run down: the answer is banked in ANSWER.md (and under `answers/`) as round N and the proposal
slot reopens, so a materially better answer can be proposed later. A member whose session finishes
is given a fresh session that reads the board, findings, and answer and adds ideas that extend,
stress-test, or deepen the work; these continuations count against no reset cap and are not
resets in the report. A session that finished within `PI_HORDE_CONTINUE_COOLDOWN_MS` (default
60000) of starting waits out the remainder first, so a member that finds nothing to do cannot spin.
A member whose last `PI_HORDE_PARK_AFTER` (default 3) continuation sessions each recorded no
new finding, fact, review, evidence or artifact is parked (a finding or fact that only matched an
existing one does not count): a `member-parked` event and a board post
record it and it gets no session until another member records a finding or an artifact revision
(`member-unparked`). When every member is parked or down the run ends on its own with outcome
`stagnated`, and no clean stop is needed because no member is running.
Crash and stall resets apply as usual. `stop-clean` and `stop-hard` end the run as usual and
`stop-clean` produces the report, deliverable, and postmortem; the last banked answer stands unless
a later proposal was validated too. `--budget=<usd>` bounds such a run by spend (see Stopping).

Usage totals in the widget, status, dashboard and reports are summed over every session each
member slot has had, so a reset or continuation never hides what the replaced session spent. The
per-session figures stay in the `member-exit` events and the per-member report sections. Input
tokens are the billed ones; the prompt tokens the provider served from its cache are shown
separately as cached, with the hit rate (cached over cached plus billed input) in REPORT.md,
SUMMARY.md and the dashboard totals row, and as `cacheRead`/`cacheWrite` on `member-exit`.

## Horde of hordes

`H/M` launches a swarm: H concurrent hordes of M members on one task, H at most 4. A plain `M` is
a swarm of one and keeps the layout above; a larger swarm gets `.horde/swarms/<swarm-id>/` with one
complete horde directory per horde (`h1/`, `h2/`, ...), each with its own ledgers, lock and
`runs/<swarm-id>-hN/`. Hordes therefore never share a lock, a dedup pass or a coverage watermark,
and run ids stay unique across the swarm.

**Partition.** A plain prompt is split before launch by a read-only planner helper (`pi -p`, the
parent's model, `PI_HORDE_PLANNER_MS` timeout) into exactly H disjoint workstreams with one
acceptance criterion each, recorded in `SWARM.md` and in each horde's `TASK.md`; every member of a
horde is told its workstream and to work only on it. If the planner cannot produce H distinct
workstreams the launch stops with that message, the swarm directory keeps the planner session and
a `SWARM.md` saying why, and the slot stays free. `plan H/M a; b; c; ...` skips the planner: the
layers are dealt round-robin to the hordes (layer 1 to h1, layer 2 to h2, ...) and each horde runs
its share as its own plan, so there must be at least H layers.

**Sharing.** Shared read, local write. Each member's system prompt lists the sibling horde
directories; `horde facts` and `horde resources` append every sibling's entries tagged `[hN]`, and
`horde list` appends their done and ruled-out ideas, so a fact, a rule-out or a lab another horde
recorded is not re-derived. Open sibling ideas are not shown and nothing is written to a sibling:
the lock, dedup and coverage rules keep their per-horde scope. Members reuse a sibling's resource
by its path, not its R#.

**Lifecycle.** The hordes start `PI_HORDE_SWARM_STAGGER_MS` (default 5000) apart so H canaries do
not hit the provider at once; each then runs the lifecycle above unchanged, with its own canary,
resets, repair, acceptance, deliverable and post-mortem. `--until-stop` applies to every horde.
Controls take horde targets: `stop-clean h2` winds one horde down, `pause h2:member-3` one member,
`stop-hard` every horde, and `status` prints one block per horde. The swarm slot frees once every
horde has written its REPORT.md; after the last horde's finalize a synthesis helper reads the
hordes' DELIVERABLE.md, REPORT.md and ACCEPTANCE.md and writes the swarm `DELIVERABLE.md`, keeping
each claim attributed to its horde and to that horde's acceptance label, and the swarm `REPORT.md`
with per-horde members, turns, tokens, cost, findings and outcome. One swarm report is injected into
the parent conversation instead of one per horde. No horde reviews another's work; a verification
pass over the merged deliverable is not built.

**Dashboard and widget.** Each swarm has its own scope in the dashboard, with horde tabs and
swarm-wide ledger, collaboration and graph pages; see [Dashboard](#dashboard). The widget shows one
line per horde.

## Finding metadata

`importance` (critical, high, medium, low, info), `confidence` (high, medium, low), and
`support` (reproduced, tested, derived, sourced, speculative) are the reporter's own labels.
Independent checks live in V# review records and never rewrite them. Each finding's current
revision is classified as `full`, `limited`, `disputed`, `unreviewed`, `legacy` (a `verified=`
heading label with no scoped review), or `superseded`; REPORT, SUMMARY, the dashboard, and
acceptance all use that classification. Clusters rank by review status, then support,
importance, independent members, and confidence.

## REPORT.md

Written at finalize: the outcome and canary result; per-member end cause (`completed`,
`model_error`, `refused`, `no_output`, `no_work`, `killed`, `exit_nonzero`, `stopped by user`) with a `partial` marker
for an abnormal end after measurable work; distinct finding clusters with review coverage,
superseded findings in their own section, and any resets; claim states; this run's facts split
from carried context; resources and cleanup results; coverage (released and still-open ideas,
the solved answer); late board posts; and consistency warnings for missing metadata,
mixed-concern clusters, unknown R# citations, and cited paths that do not exist (rooted URL paths
and templates with a date or placeholder slot, such as `logs/gate-YYYY-MM-DD.jsonl` or
`out/<id>.json`, are not checked). DELIVERABLE.md is also warned when it cites an artifact
ACCEPTANCE.md does not accept without saying so in the citing paragraph, or cites a V# for an
F# or A# whose current revision that review did not check. A deliverable that cites an unknown
R#, or a V# of another target or an earlier revision, goes back to the synthesis member once with
those citations named (`deliverable-corrected` in events.jsonl). Any still wrong after that are
struck and listed under "Citation errors (removed)": one that stood alone goes with its
punctuation, and one that is part of a sentence leaves `[citation removed]`. COLLABORATION.md marks each review
of a revision its target has since left as `EARLIER REVISION`. A killed
member's summary is reconstructed from its last board post. The message injected into the parent
carries a one-line diagnosis and, when generated, the post-mortem text.

## Configuration

| variable | default | effect |
|----------|---------|--------|
| `PI_HORDE_DASHBOARD_PORT` | 7433 | dashboard port when `--dashboard` names none |
| `PI_HORDE_CONTINUE_COOLDOWN_MS` | 60000 | `--until-stop`: a finished session younger than this waits out the remainder before its fresh session starts |
| `PI_HORDE_PARK_AFTER` | 3 | `--until-stop`: continuation sessions in a row that record no work before a member is parked; 0 disables parking |
| `PI_HORDE_PARK_POLL_MS` | 2000 | how often a parked member checks for new work by others |
| `PI_HORDE_MAX_MINUTES` | off | clean stop at a wall-clock deadline |
| `PI_HORDE_CANARY_MS` | 60000 | time for member-1 to produce output before a retry |
| `PI_HORDE_STALL_MS` | 1800000 | reset a member with no ledger write for this long; `0` disables |
| `PI_HORDE_RESET_CAP` | 2 | resets per member |
| `PI_HORDE_SWARM_STAGGER_MS` | 5000 | pause between one horde's launch and the next in a swarm |
| `PI_HORDE_PLANNER_MS` | 300000 | planner helper timeout when a swarm partitions a plain prompt |
| `PI_HORDE_ACTIVE_GRACE_MS` | 15000 | one clean-stop extension for a member still producing output |
| `PI_HORDE_WRAP_UP_MS` | 30000 | wrap-up time a member is owed after a tool call that was running when the clean stop was requested returns |
| `PI_HORDE_LATE_CAP_MS` | 60000 | longest the clean-stop deadline is held for such members |
| `PI_HORDE_SOLVED_CONFIRM_MS` | 120000 | wait for a second member to validate a solve |
| `PI_HORDE_SOLVED_STOP_MS` | 30000 | extra wind-down window for a solve landing at the deadline |
| `PI_HORDE_SOLVED_COLLAB_GRACE_MS` | `PI_HORDE_SOLVED_CONFIRM_MS` | how long a validated answer waits on open requests before it commits with them recorded as limits |
| `PI_HORDE_ALLOW_UNVERIFIED` | unset | `1` accepts a validated answer with unverified findings |
| `PI_HORDE_REPAIR_ROUNDS` | 4 | post-discovery repair rounds (max 6; `0` disables) |
| `PI_HORDE_REPAIR_MS` | demand-sized | total repair time: one `PI_HORDE_REPAIR_MIN_MS` per demand unit (max 6) plus two recheck shares; a number here is a flat total |
| `PI_HORDE_REPAIR_TOKENS` | demand-sized | total repair tokens: one `PI_HORDE_REPAIR_MIN_TOKENS` per demand unit (max 6) plus two recheck shares; a number here is a flat total |
| `PI_HORDE_REPAIR_MIN_TOKENS` | 40000 | token floor per attempt; below it scheduling stops with a `repair-skipped` event |
| `PI_HORDE_REPAIR_MIN_MS` | 60000 | time floor per attempt; the clock is split only among attempts the token budget can fund |
| `PI_HORDE_REPAIR_TURNS` | 40 | turn cap per attempt; an attempt still reading its inbox at the cap is stopped with `turns` |
| `PI_HORDE_DELIVERABLE` | on | `off` skips the synthesis member |
| `PI_HORDE_POSTMORTEM` | on | `off` skips the automatic post-mortem |
| `PI_HORDE_POSTMORTEM_MS` | 300000 | deliverable and post-mortem helper timeout. Unset, the 300000 base covers 100,000 inlined characters and grows in proportion past that; set, the value is flat |
| `PI_HORDE_INLINE_FILE_CAP` | 64000 | largest file, in characters, inlined into a helper's task; a larger one is named for the helper to read |
| `PI_HORDE_INLINE_TOTAL_CAP` | 262144 | total characters inlined into one helper's task |
| `PI_HORDE_CLEANUP` | on | `off` skips resource teardown and leaves processes members started running |
| `PI_HORDE_CONTEXT_CAP` | unset | member: set by the parent from `--context-cap`; the context size in tokens at which the member compacts |
| `PI_HORDE_REMIND_CALLS` | 8 | member: tool calls between goal reminders; `0` disables |
| `PI_HORDE_REMIND_MS` | 600000 | member: time between goal reminders; `0` disables |
| `PI_HORDE_INBOX_TURNS` | 12 | member: extra turns a finishing session may take to read targeted messages; insertions while it is still working are not counted |

The parent sets `PI_HORDE_MEMBER`, `PI_HORDE_DIR`, `PI_HORDE_RUN`, `PI_HORDE_NAME`,
`PI_HORDE_ROLE`, `PI_HORDE_ATTEMPT`, `PI_HORDE_PARENT_PID`, and in a swarm `PI_HORDE_SIBLINGS`
on each child itself.

## Code map

`index.ts` only wires things up: a member process registers the `horde` tool; the parent
registers the `/agent-horde` command, the report renderer, and the shutdown hook.

```
index.ts              entry point: member tool or parent command, by PI_HORDE_MEMBER
args.ts               /agent-horde argument parsing and usage text
config.ts             `--config`: reads and checks a run's JSON config file
format.ts             shared text, time, token, and error formatting
member.ts             member process spawn, event log parsing, child tracking
prompt.ts             member system prompt, TASK.md, SUMMARY.md, REPORT.md, status text
reminder.ts           periodic goal reminder appended to member tool results
session-log.ts        member session transcript reader for the dashboard
watchdog.ts           child exits when its parent pid is gone
widget.ts             TUI widget above the editor
citations.ts          R#/F#/T# and file-path citation checks for findings and generated artifacts
dashboard.ts          localhost HTTP server; dashboard-data.ts loads pages, dashboard-html.ts renders
build-info.ts         the running package's version and checkout commit, for the dashboard footer
collaboration-report.ts  acceptance checks, frozen snapshots, collaboration metrics
run-graph.ts          events.jsonl projected into lanes, phases, nodes, and edges with dashboard links
run-graph-svg.ts      the swimlane SVG and its legend; run-graph-mermaid.ts the Mermaid export and GRAPH.md
swarm-graph.ts        a swarm's hordes as lanes of lifecycle marks, plus the merge step

ledger/               one module per .horde/ document, all writes under the .horde lock
  files.ts            paths, init, atomic writes, shared entry formatting
  lock.ts             cross-process .horde lock
  text-match.ts       duplicate and overlap detection
  ideas.ts board.ts findings.ts facts.ts claims.ts resources.ts concerns.ts
                      IDEAS.md, BOARD.md, FINDINGS.md, FACTS.md, CLAIMS.md, RESOURCES.md, CONCERNS.md
  clusters.ts         finding clusters and ranking for the report
  events.ts           locked durable events, retry ids, torn-tail recovery
  collaboration.ts    event-derived messages, evidence, revisions, reviews, and contracts
  run-signals.ts      per-run files: clean-stop sentinel, heartbeats, SOLVED signals, ANSWER.md

tool/                 the member-side `horde` tool
  params.ts           tool parameter schema
  actions.ts          one handler per ledger action, dispatched by runHordeAction
  hints.ts            solved, verification, and idle nudges appended to results
  register.ts         tool registration, heartbeat, goal reminders
  collaboration-actions.ts  targeted messages, evidence, review, and revision transitions
  collaboration-target.ts   owner and revision lookup, retained artifact copies
  collaboration-view.ts     paged collaboration summaries and compact write receipts
  inbox.ts            turn-boundary delivery and persisted receipts
  context-cap.ts      `--context-cap`: a smaller advertised context window so pi compacts at the cap
  wind-down.ts        clean stop in the member: refuse non-horde tools, insert the wrap-up message
  resource-contract.ts      resource generations, readiness, leases, and port coordination

run/                  the parent-side run lifecycle, sharing one HordeState
  types.ts            HordeRun, Swarm, HordeState, ReportDetails
  command.ts          /agent-horde dispatch, horde-prefixed targets, session shutdown
  setup.ts            run directory, TASK.md, roles, plan seeding
  swarm.ts            swarm directories and ids, dealing plan layers, planner output parsing
  swarm-finalize.ts   the swarm slot, the merge step, SWARM.json
  swarm-report.ts     per-horde totals: the swarm REPORT.md and the injected message
  launch.ts           dashboard, deadline, partition, staggered canary preflights, fan-out
  supervise.ts        member spawn, reset on exit, stall detection
  budget.ts           `--budget`: swarm-wide spend check, wrap-up reserve, admission of new sessions
  schedule.ts         artifact review assignment and superseded-dependency handoffs
  repair.ts           bounded post-discovery reviews, owner repair, and recheck attempts
  solved.ts           two-phase SOLVED poll
  controls.ts         stop-hard, pause and resume, clean stop and its deadline, tell
  sauron.ts           `--sauron`: the watcher's inspections, task queue, worker and final wrap-up
  finalize.ts         reconcile, cleanups, SUMMARY.md and REPORT.md, report message, GRAPH.md
  reap.ts             stop processes a run's members left running at finalize
  lifecycle.ts        parent lifecycle events in events.jsonl
  synthesis.ts        deliverable, post-mortem, swarm merge and planner helper agents
  diagnosis.ts        one-line run diagnosis
  ui.ts               widget mount, status line, report renderer, notifications
  completions.ts      command argument completions
```

## Tests

From the repository root, after `npm install`:

```
npm test        # node tests/run.mjs
npm run lint    # oxlint: undefined identifiers, import cycles, ≤100 lines per function, ≤5 params
```

The runner executes every `tests/*-test.mjs` and `*-regression.mjs` in its own process; each
file also runs directly. Tests load the TypeScript sources through jiti from the installed pi
package, found via `node_modules`, `npm root -g`, the managed install under `~/.pi/agent/install`,
or `PI_PACKAGE_DIR`. jiti does not type-check, so `horde-imports-test` verifies that every
relative import names a real export. The dashboard tests build a synthetic `.horde` fixture at
run time, so nothing machine-specific is checked in.

The suite establishes protocol behavior, not model quality. To evaluate the latter, compare fixed
tasks with repair disabled, repair enabled, and a single-agent baseline under the same model,
budget, and tool access, and use the `MANIFEST.json` and `ACCEPTANCE.json` hashes to identify
what was scored.
