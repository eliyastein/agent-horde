<h1 align="center">agent-horde</h1>

<p align="center">
  A coordination protocol for small agent swarms, and the <a href="https://pi.dev">pi</a> extension that runs it.
</p>

<h3 align="center"><a href="https://agent-horde.dev">agent-horde.dev</a></h3>

<p align="center">
  <a href="https://agent-horde.dev"><img src="https://img.shields.io/badge/website-agent--horde.dev-ff6b1a" alt="project website"></a>
  <a href="https://www.npmjs.com/package/agent-horde"><img src="https://img.shields.io/npm/v/agent-horde" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/agent-horde"><img src="https://img.shields.io/npm/dm/agent-horde" alt="npm downloads per month"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="no runtime dependencies">
  <a href="https://pi.dev/packages"><img src="https://img.shields.io/badge/pi-package-6f42c1" alt="pi package"></a>
  <a href="https://github.com/eliyastein/agent-horde/issues"><img src="https://img.shields.io/github/issues/eliyastein/agent-horde" alt="open issues"></a>
  <a href="https://github.com/eliyastein/agent-horde/stargazers"><img src="https://img.shields.io/github/stars/eliyastein/agent-horde?style=flat" alt="stars"></a>
  <a href="https://github.com/eliyastein/agent-horde/commits/main"><img src="https://img.shields.io/github/last-commit/eliyastein/agent-horde" alt="last commit"></a>
  <a href="#benchmark-financebench"><img src="https://img.shields.io/badge/FinanceBench-89.3%25-ff6b1a" alt="FinanceBench strict score 89.3%"></a>
</p>

## Why

The big labs solve big problems by pointing large swarms of agents at them. agent-horde brings
this to a size one person can run from a terminal: a horde of up to twelve pi agents on one
task, or a swarm of up to four hordes, 48 agents in all. Each agent is its own process, and they
coordinate through markdown files you can read while they work.
It is for regular users who want to experiment with small swarms and learn where they go wrong.

## Quick start

```
pi install npm:agent-horde
```

Then start pi in a directory that holds only the material to study:

```
/agent-horde --dashboard 6 audit the HTTP handlers under src/api for authorization bugs
```

Six members start on the prompt, a widget above the editor tracks each one, the dashboard is at
`http://127.0.0.1:7433/`, and a report lands in your conversation when the run ends.
[Before your first run](#before-your-first-run) covers member tools and prompt setup.

## Screenshots

All three are from one test run: six deepseek-flash members reviewing this repository for vestigial
code before the first release, manually stopped clean after five minutes.

The widget above the pi editor while the members work:

![The member widget above the pi editor: six members running, each with its status, current activity, elapsed time, and turn count](docs/images/widget.jpg)

The dashboard's run overview, refreshing live:

![The dashboard run overview: prompt, model, members table with turns, tool calls, tokens, and cost](docs/images/dashboard.png)

The same run as a graph: one lane per member, phase bands, ideas and findings as boxes, reviews
and challenges as edges, every node is a deeplink into the dashboard:

![The run graph: a swimlane with ideas, findings, artifacts, reviews, and messages linked across member lanes](docs/images/graph.png)

## What it is

**A protocol.** Members share ledgers: ideas, findings with evidence, facts, claims, resources, and
a board. One tool mediates every write and enforces the rules: one owner per idea, no finding
without a claimed idea and a named concern, no duplicates, reviews pinned to the revision they
checked, and an answer that counts only after a second member validates it. All actions land in
an append-only event log.

**A pi extension.** One command starts a run, a widget tracks each member, a dashboard shows the
ledgers and the event stream, and the run ends with a report, a deliverable built from the
verified findings, and a post-mortem written by a reviewer that reads the whole run.

**Self-improving.** The extension improves by iterating on its own post-mortems. Every run ends
with a reviewer's critique of how the members coordinated, and the rules in the tool trace back
to critiques of earlier runs. Feed a post-mortem back to pi and ask it to implement the suggested
fixes, or open it as a GitHub issue here.

## Where it works best

It does best on research tasks that reward going wide and pulling exact evidence out of large
material: security review of a codebase, OSINT hunts, audits, analysis of filings or papers. On
FinanceBench it answered all 50 pure lookup questions correctly in both runs; every miss was a
judgment question.

Run it in a clean directory that holds only the material under study. Members execute tools in
the working directory, the ledgers land in `.horde/` there, and every member reads the `AGENTS.md`
found there as its brief. Unrelated files cost members context and invite them to wander. Ledgers
from earlier runs persist in `.horde/` and will steer members; start with a fresh one when the
task changes.

A horde is at most twelve members. For more hands, run a swarm of up to four hordes: `3/12`
launches three hordes of twelve on disjoint workstreams of one task, each with its own ledgers,
and merges their deliverables at the end. The largest launch is `4/12`, 48 members.

**Tips.**

- Ask pi to interpret the findings while the run is going; the ledgers are plain files it can read.
- Ask pi to summarize or act on the report once the run is complete.
- Not sure how to write the prompt? See [Before your first run](#before-your-first-run).

## Install

Requires [pi](https://pi.dev) 1.2 or newer and Node 20 or newer.

```
pi install npm:agent-horde
```

Or from the repository, pinned to a tag:

```
pi install git:github.com/eliyastein/agent-horde@v0.11.0
```

To hack on it, clone and install in place. pi loads the files from the clone, so edits take effect
on the next `/reload` or session:

```
git clone https://github.com/eliyastein/agent-horde.git
pi install ./agent-horde
```

The [changelog](CHANGELOG.md) lists what each release changed.

## Before your first run

**Member tools.** Each member is an ordinary pi process started in the working directory. It has
the tools your pi already has: the built-in ones, plus every extension, package and MCP server you
have installed. agent-horde adds the `horde` tool and nothing else, so it ships no web search, page
fetching or browser. Before a task that needs the web:

- Install a web search and fetch package, for example
  [pi-web-access](https://github.com/nicobailon/pi-web-access), and confirm it works in a plain pi
  session first.
- Check which search provider it uses. Some packages pick one automatically from the accounts and
  keys they find, and the pick can be a paid API. Every member searches, so the cost multiplies by
  the member count.
- A browser tool is optional. Some sites answer automated fetches with a bot challenge; when a
  member opens a visible browser window you can solve the challenge by hand.

Members also read your global `~/.pi/agent/AGENTS.md` along with the one in the working directory.
Standing rules for every member go there, such as "try web search before opening a browser".

**Setting up a run.**

1. Create a directory for this run only.
2. Put the material under study in it: the code, the documents, or an empty folder for outputs.
3. Open your coding agent in that directory, point it at this repository, and ask it to write a
   horde prompt for your task. Have it also write an `AGENTS.md` there with the background every
   member needs: scope, output files and their format, and what to leave alone.
4. Read both files, start pi in the directory, and paste the command.

A one-line prompt with no `AGENTS.md` also works. The detailed setup pays off when the output has
to follow a format or the task has rules members must not break.

## Usage

Start pi in the directory the horde should work on, then:

```
/agent-horde --dashboard 6 audit the HTTP handlers under src/api for authorization bugs
```

Six members start on the prompt with the session's model and thinking level. The command returns
at once; a widget above the editor shows each member's status, current tool, turns, and resets,
and the dashboard is at `http://127.0.0.1:7433/`. In this form members divide the work
themselves: each reads the board, claims an idea nobody else owns, and moves on when it is done or
ruled out.

| form or flag | effect |
|---|---|
| `<count> <prompt>` | 1 to 12 members divide the work themselves |
| `plan <count> a; b; c` | the partition is fixed at launch, one layer per member |
| `H/M <prompt>` | a swarm: H hordes of M members on disjoint workstreams, at most four hordes |
| `--dashboard[=<port>]` | serve the read-only dashboard on localhost, port 7433 by default |
| `--sauron` | pick a watcher model in Pi that automatically runs follow-up tasks |
| `--until-stop` | keep the horde working after a validated answer, until you stop it |
| `--budget=<usd>` | clean-stop the run when the members' combined spend nears the ceiling |
| `--context-cap=<tokens>` | each member compacts its own context past that many tokens |
| `--continue` | rerun the directory's last run with its prompt, roster, and ledgers |
| `--config=<file.json>` | launch the run a JSON file describes, with a model and a workstream per member ([reference](docs/REFERENCE.md#usage)) |
| `--no-verifier` | skip the verifier role that a run of three or more gives its last member |

[The reference](docs/REFERENCE.md) covers each of these in full.

### Planned runs

When you already know how the work splits, use `plan` to fix the partition at launch:

```
/agent-horde plan --dashboard 4 parser; type checker; code generator
```

Each layer becomes a seeded idea owned by one member, recorded in the run's `PLAN.md`, and that
member works only its layer. Layers are assigned round-robin, so more layers than members gives
some members two. Members without a layer become verifiers. `plan` suits "analyse each X" tasks;
split design work by output type, such as spec, prototype, and generator, rather than by theme.

### Open-ended runs and budgets

**Watcher.** `/agent-horde --sauron 4 <prompt>` opens Pi's model picker with the previous
project choice highlighted. Escape cancels launch. The four members retain their usual models.
Each horde gets one extra watcher. Every 60 seconds it sends the task and new assistant text
to the selected provider for tool-free inspection. It prioritizes refusals, then abandoned
tasks and unexplored approaches. The inspection includes the run's findings with their review
state and its ideas, so work another member has settled is not proposed again. Failed inspections retry with backoff up to eight minutes.

**Enabling `--sauron` authorizes automatic follow-up work.** The watcher starts one Pi
child at a time with normal member tools and the shared ledger identity `sauron`. These
tasks can change files and run commands. Use a trusted workspace and provider.
The widget and dashboard show queued tasks and intervention counts. Inspections and work
share the run deadline and Pi-reported budget. A model priced at zero adds tokens and
no spend. Synthesis starts as soon as the final inspection and work finish. Remaining
watcher work is capped at two minutes after inspection; after the first minute the worker is
asked to record what it has and queued tasks are cancelled. Manual stops cancel it.

Open the watcher link on the dashboard overview for the worker log and transcript.
Findings shows the latest Sauron board post separately from filed findings. REPORT.md
and SUMMARY.md include intervention results. Synthesis checks those results against
the frozen ledgers; a worker summary alone does not count as reviewed evidence.

A run normally winds down once a validated answer exists and every idea is closed. `--until-stop`
keeps the whole horde working until you stop it: a validated answer is banked as the current one
and the proposal slot reopens, and a member whose session finishes gets a fresh session told to
extend, stress-test, or deepen the work. A member whose continuation sessions keep adding nothing
is parked until another member records something new, and the run ends as `stagnated` when every
member is parked.

`--budget=<usd>` bounds the spend. Once the members' combined cost comes within a reserve of the
ceiling, the parent performs a clean stop on its own and the report says `stopped at budget`.
The reserve pays for the members' wrap-up (5%) and for one repair round after the stop (10%), in
which members answer the blocking requests and review the findings the stop left open. The spend counted is what the members' model calls
report; the planner, deliverable, and post-mortem helpers are not included.

`--context-cap=<tokens>` stops a long run on a large-window model from re-reading its whole
history on every call.

```
/agent-horde --until-stop --budget=20 --context-cap=100000 8 audit the HTTP handlers under src/api
```

### Continuing a run

```
/agent-horde --continue
```

This reruns the directory's most recent run with the same prompt and member roster in the same
`.horde/`, so the new members inherit the earlier findings, ideas, board, and collaboration. The
earlier run's launch flags carry over, and a flag given next to `--continue` overrides the
inherited one. A planned run continues with its prompt and member count but not its per-member
layers, and a swarm cannot be continued yet.

### Swarms

A count of `H/M` runs a swarm: H hordes of M members on one task. A planner helper first splits
the task into H disjoint workstreams with acceptance criteria, and each horde works only its
slice with its own ledgers under `.horde/swarms/<id>/hN/`. If the planner cannot produce H
distinct workstreams, the launch stops and says so. `plan 3/12 a; b; c; d; e; f` skips the planner
and deals the layers round-robin to the hordes. Members read the other hordes' facts, rule-outs,
and resources through the `horde` tool but write only to their own horde. When the last horde has
finished, a synthesis helper merges their deliverables into the swarm's `DELIVERABLE.md`, each
claim attributed to its horde. `--until-stop` applies to every horde, and `--budget` is one
ceiling for all hordes combined.

```
/agent-horde --dashboard=1234 3/12 audit the service for authorization bugs
```

### Controlling a run

| command | effect |
|---|---|
| `/agent-horde status` | the active run and each member; one block per horde in a swarm |
| `/agent-horde stop-clean [postmortem] [--grace <s>]` | members wrap up, then the run finalizes; this is how an `--until-stop` run ends. `--grace` sets the wrap-up window in seconds, 90 by default |
| `/agent-horde stop-hard` | terminate members now |
| `/agent-horde pause`, `resume` | suspend and resume member processes |
| `/agent-horde tell <text>` | send running members an instruction; each reads it at its next turn |
| `/agent-horde tell sauron <task>` | hand the `--sauron` watcher a task; its worker runs it without an inspection |
| `/agent-horde help` | every flag and target |

Every control takes a target: `member-3`, `h2` for one horde of a swarm, `h2:member-3` for one
member of one horde, or `all`; a bare `member-3` in a swarm names that member in every horde.

When the run ends, the report is injected into your conversation. Everything else stays under
`.horde/`; add it to your `.gitignore`.

## The protocol

**Roles.** Members claim ideas, work them, file findings with evidence, and mark ideas done or
ruled out. The verifier reproduces other members' findings, records reviews, and contests what
does not reproduce. The parent, your pi session, assigns reviews, resets members that stall or
die, runs the repair phase, freezes acceptance, and writes the report.

**Ledgers.** Markdown files in `.horde/`, written only through the tool under one lock.

| file | holds |
|---|---|
| `IDEAS.md` | the checklist: open, claimed, done, and ruled-out ideas |
| `BOARD.md` | one-line progress posts |
| `FINDINGS.md` | findings with importance, confidence, support, concern, and evidence |
| `FACTS.md` | checkable facts about the target |
| `CLAIMS.md` | assertions that can be confirmed, contested, retracted, or superseded |
| `RESOURCES.md` | shared datasets, harnesses, and sandboxes, with owner and reusers |
| `CONCERNS.md` | the concern slugs findings are filed under |
| `runs/<id>/events.jsonl` | every action by every member and the parent, in order |

**Lifecycle.**

1. **Canary.** One member starts alone; the rest fan out once it produces output.
2. **Discovery.** Members claim ideas and file findings. The parent assigns reviews of published
   artifacts and resets any member silent for thirty minutes or exiting abnormally.
3. **Repair.** Members get short targeted sessions to answer open blockers and review requests,
   within a token and time budget.
4. **Finalize.** Acceptance is frozen and `REPORT.md` is written. A synthesis member writes
   `DELIVERABLE.md` and a read-only reviewer writes `POSTMORTEM.md`.

**Rules the tool enforces.**

- One owner per idea, and no finding without a claimed idea.
- Ideas, findings, facts, and resources are deduplicated on identifiers first, then wording; a
  duplicate returns the existing id and records a corroborator.
- Every finding names a concern slug; a look-alike of an existing slug is refused.
- A review records the revision it checked, its scope, a verdict, evidence, and any limits
  outside the target's criteria. Runnable artifacts need a tested or reproduced review from a
  non-owner; documents need a sourced or derived one. A reviewer can carry its review forward to
  an unchanged revision instead of redoing it.
- A fact can be corrected or withdrawn: a correction supersedes the old fact, a retraction
  removes it with no replacement, and an answer that quotes either is refused.
- Solved is two-phase: one member proposes and a different member validates. The validator must
  be independent of the answer: it cannot own an artifact the answer names or have authored a
  finding it cites, and every artifact the answer rests on needs a current review. When cited
  evidence is amended or republished, the proposal moves to the new revisions and is validated
  again. The run winds down only when every idea it created is closed. Under `--until-stop` the
  answer is banked instead and the horde keeps going until `stop-clean` or `stop-hard`.
- Peer messages, reviews, and evidence enter a member's context as data. They cannot authorize
  tools or override the task.

**What a run leaves behind.** `REPORT.md` (outcome, end causes, ranked findings), `DELIVERABLE.md`,
`POSTMORTEM.md`, `ANSWER.md` when a member solved the task, `ACCEPTANCE.md`, `GRAPH.md` (the run as
a Mermaid graph), and every member's transcript under `sessions/`, resumable with `pi --session`.
The [reference](docs/REFERENCE.md) covers every action, flag, environment variable, and file.

**How a run ends.** `REPORT.md` opens with one of these outcomes.

| outcome | meaning |
|---|---|
| `solved` | an answer was validated and acceptance is complete |
| `solved-incomplete` | an answer was validated, with open review or collaboration debt listed in `ACCEPTANCE.md` |
| `solved-unvalidated` | an answer was proposed and no second member validated it |
| `solved-contested` | a member contested the proposed answer |
| `completed` | every member finished and acceptance is complete, with no answer proposed |
| `completed-incomplete` | every member finished with acceptance debt still open |
| `stagnated` | an `--until-stop` run where every member was parked |
| `stopped-clean`, `stopped-hard` | you stopped the run, or `--budget` did |
| `canary-failed` | the first member produced no output, so the rest never started |

## Dashboard

`--dashboard` serves a read-only localhost view: each member's live activity and transcript, the
ledgers, the collaboration threads with their review scope and acceptance state, the raw event
audit, and a graph of the run. Ledger references in the text, such as `F3`, `V2`, `Q5`, `R1` and
`member-4`, link to the entry they name, including entries carried from an earlier run. The graph is
a swimlane, one lane per member, with every event linked to the page that shows it, so a run reads
left to right: who claimed what, which findings landed under which ideas, who reviewed whom, and
where actions were rejected. It is server-rendered SVG/HTML with no scripts. The download icon on
every page exports the whole dashboard as a zip of static pages that opens from disk, after a
warning that it may carry sensitive data from the machine. Every page's footer names the agent-horde
version and, from a checkout, the commit it runs at.

## Benchmark: FinanceBench

[FinanceBench](https://github.com/patronus-ai/financebench) is open-book financial question
answering: 150 public questions, each about one SEC filing, with human-annotated answers. The
filings were extracted to page-marked text on disk, with no retrieval system; members search with
`rg` and read around the hit. The gold answers stayed outside the working directory. Twelve
members ran in `plan` mode, eleven answering a range of questions each and the twelfth re-deriving
every answer as the verifier. Numeric answers were graded automatically within 1%; free-text
answers from a judge file.

| model | strict | partial counted correct | cost | wall clock |
|---|---|---|---|---|
| openai-codex/gpt-6.1-sol, thinking max | 134/150 (89.3%) | 142/150 (94.7%) | $5.21 | 18m53s |
| deepseek/deepseek-flash, thinking high | 131/150 (87.3%) | 138/150 (92.0%) | $1.06 | 12m15s |

In the paper's human-graded results, GPT-4 variants given the gold evidence in context scored 84%
to 89%, and the same models with a single vector store scored 42% to 50%.

## Contributing

Welcome: bug reports, small fixes with a test, and feature requests as issues. Most welcome of
all: the `POSTMORTEM.md` and `REPORT.md` of your own runs, with the target described and anything
sensitive removed. Post-mortems are how the protocol improves.

Large pull requests and redesigns are declined. Open an issue first if you are unsure.

Development: `npm install`, then `npm run check` runs lint, typecheck, and the suite. A change in
behaviour adds an entry under `[Unreleased]` in the [changelog](CHANGELOG.md).

## Security

Read [SECURITY.md](SECURITY.md) before running a horde on something you care about. Members
execute tools in your working directory, and what one member writes, another reads.

## License

[MIT](LICENSE)
