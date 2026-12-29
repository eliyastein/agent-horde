# Changelog

Notable changes to agent-horde. The format follows Keep a Changelog; versions follow semver.

## [Unreleased]

### Changed

- A `stop-clean` gives the Sauron watcher's running worker the wrap-up the members get (#244). The
  worker was killed in the same second as the stop request, so work it had not filed was lost and
  its idea went back to the pool. It is now refused tools other than `horde`, told to record what
  it has, and ended when the grace period is over; `sauron-wrap-up` records the grace period.
  `stop-hard` and a budget stop still end it at once.

- After a compaction a member is shown only its blocking threads in full again (#232). The other
  open threads it had already been shown are named by id in one line that points to `horde inbox`,
  and that line writes no delivery receipt. A compaction used to insert every open thread in full
  again, which with a low `--context-cap` repeated the same threads many times over.

### Fixed

- Reviews still record corrections and refutations during a user-requested clean stop (#253).
  If the owner is already wrapping up, the review receipt explains why no blocking request was
  opened.

- A `tell sauron` task that is cancelled before it starts is reported (#253). A task that waited
  behind a busy worker was dropped at a stop or at the final wrap-up with the watcher's own
  proposals, and nothing said so. A warning now names the cancelled tasks, the Sauron section of
  SUMMARY.md and REPORT.md lists each as "From operator (not started)", and `sauron-cancelled`
  records how many of the cancelled tasks came from the user (`operator`).
- The dashboard's Findings page shows when the watcher's latest board post was made (#253). The
  post carried no time, so a coordination note from minutes earlier read as current status. The
  heading now ends with the post's clock time, and a leading `sauron:` in the post is dropped
  because the heading already names the author.
- `drop` of an idea that is already done or ruled out is refused (#253). It was applied: the idea
  went back to the pool as open and its result note was discarded, so a member that closed an
  idea and then dropped it "to re-claim" left the report showing work that produced nothing. The
  refusal quotes the idea's note and names the two ways on: file under the idea with
  `finding idea=<id>`, or add a new idea for further work.

## [0.11.0] - 2026-12-28

### Added

- `/agent-horde --config=<file.json>` launches the run a JSON file describes (#221). Top-level
  keys mirror the launch flags (`prompt` or `promptFile`, `count`, `dashboard`, `untilStop`,
  `budget`, `contextCap`, `noVerifier`), and `members` is an array whose entry N gives member-N
  its own `model` (`provider/id`) and `workstream`. Members without a model run on the session's
  model, and `--continue` keeps each member's model. A launch flag or a prompt typed next to
  `--config` wins over the file. An unknown key, a model pi does not list, or `hordes` stops the
  launch before anything is spawned. TASK.md, REPORT.md and the `run-start` event list the
  per-member models.
- `/agent-horde --sauron` adds a watcher to the run (#220). Pi's model picker opens before
  launch and the chosen model plays the watcher, while the members keep the session's model. The
  project's previous choice is highlighted, and Escape cancels the launch. Every 60 seconds the
  watcher sends the task and the members' new assistant text to that model for a tool-free
  inspection, which proposes follow-up tasks for refusals first, then abandoned tasks and missed
  approaches. Each horde runs one watcher worker at a time with member tools under the ledger
  identity `sauron`, so enabling the flag authorizes automatic follow-up work. Inspections and
  workers count against the run's budget and deadline, a manual stop cancels them, and a final
  pass before synthesis is capped at two minutes. The widget, dashboard, SUMMARY.md and REPORT.md
  show the watcher's state, interventions and worker summaries, and `run-start` records its
  model. The flag works with `--config` and `--continue`.

- `/agent-horde tell sauron <task>` hands the watcher of a `--sauron` run a task from the user
  (#251). The task is recorded as a `sauron-proposal` event with `source: "operator"` and goes
  straight to the watcher's worker, which starts it when idle and otherwise after the tasks ahead
  of it. The worker is told the task comes from the user, and its summary is listed in REPORT.md
  and SUMMARY.md as "From operator". In a swarm the horde is named: `tell h2:sauron <task>`.
  Nothing is sent when the run has no watcher, is stopping, or already has twelve tasks queued.
  Before, `tell sauron <text>` was read as an instruction starting with the word "sauron" and
  sent to every running member.

### Changed

- The member guidance for `review` gives a test for sorting a caveat into `unchecked` or `limits`
  (#210): each `unchecked` entry quotes or names the sentence of the target's claim or criterion
  it leaves unverified, a caveat that points to no such sentence goes in `limits`, and each caveat
  is stated once. Before, the guidance described the two fields by example, and the reviewers in
  a run filed every caveat on the same side: all under `limits` in one run, including a gap
  inside a claim, and all under `unchecked` in the next, including findings reproduced in full.
- An `unchecked` text counts as "nothing unchecked" only when its opening clause is that
  declaration ("none", "nothing in the claim is unchecked") (#210). Before, the words "nothing" or
  "none" followed anywhere by "unchecked", "unverified" or "left" graded the review as full
  coverage, so an entry quoting a claim sentence such as "None of the routes enforce auth" as left
  unverified, or a gap followed by "nothing else left", was read as no gap.

- The receipt of `solved` and of `confirm-solved` states how the findings the answer cites were
  reviewed (#208): how many have `reproduced`, `tested`, `derived` or `sourced` as the strongest
  method of a supporting current-revision review, how many have a full-scope review, and which
  are limited, unreviewed or refuted. It says to word the answer and the confirmation to match
  and to file a check as evidence before mentioning it. Nothing is added when every cited finding
  was reproduced in full. Before, an answer said all 12 findings were independently reproduced
  over 9 `reproduced` and 3 `tested` reviews, and a confirmation called 11 limited reviews full
  support.

### Fixed

- The repair phase leaves out members the user stopped by name (#253). Their queued requests were
  counted when the phase was sized, and each attempt then returned at once, so a run recorded a
  repair phase with three queued items that ended 100 ms later with no tokens spent and no reason.
  Such members are now recorded once in a `repair-skipped` event with reason `stopped-by-user`,
  the phase opens only when another member has work, and SUMMARY.md's repair line names them as
  not attempted after a user stop.
- A `finding` call without `idea` is refused with the name of the missing parameter and the ideas
  the caller holds, down to the exact `idea=N` to add when it holds one (#253). The refusal used
  to read "finding idea is required; claim the work before reporting it". A `--sauron` worker that
  already held its claim took that as a claim problem during its wrap-up: it re-claimed, closed
  and dropped the idea, repeated the same call four times, and was stopped with its finding
  unfiled.
- REPORT.md's per-member line counts every session of a member (#232). It showed the turns and
  tokens of the member's last session only, so a member that was reset or resumed had one total
  in REPORT.md and a larger one in SUMMARY.md (277 against 415 turns in one run).
- The note a reviewer gets after correcting an artifact names at most eight of the findings the
  artifact depends on, then gives a count of the rest (#232). A correction on a roster that
  depended on 23 findings named all 23.
- A resumed member session no longer writes a second delivery receipt for every message its
  earlier session received (#232). The resumed session's history still holds those insertions,
  and each one was recorded again under the new attempt in one burst. One member logged 293
  delivery receipts for 37 messages, part of them from this.
- The `--sauron` watcher sees what the run has recorded (#244). Each inspection now includes the
  run's findings with their review state and its ideas, so a member saying it did not verify a
  finding is no longer read as a gap when another member has reviewed it in full.
- The `--sauron` watcher drops a proposal that restates a task it already proposed (#244). Only
  an identical task text was caught, so the watcher model reworded a task its worker had just
  claimed and it was queued a second time; the second worker found the work done.
- The `--sauron` worker is asked to record its work 60 seconds before its final window closes
  (#244): it gets the wrap-up message, tools other than `horde` are refused, and queued tasks are
  cancelled. Before, it was killed at the end of the window with nothing filed.
- A clean stop requested after every member has exited ends at once (#244). When an answer was
  validated just after the last exit, the stop kept its 90 second deadline, then recorded a
  `stop-hard` and told the user it was terminating members that were already down.
- The deliverable, post-mortem and planner helpers read their task on stdin (#232). The task holds
  the inlined ledgers, about 260 KB on a large run, and was passed on the command line, where it
  made process listings very large and exceeded the 128 KB Linux allows one argument.

## [0.10.0] - 2026-12-26

Thanks to @Rishabh4453 for contributing the three review-state fixes from the #207
post-mortem (#209).

### Changed

- A budget stop is followed by one repair round (#232). `--budget` now stops discovery a further
  10% below the ceiling and spends what is left on a single repair round: members answer the
  blocking requests and review the findings the stop left open, each attempt capped in dollars
  (`allowance.usd`, asked to wrap up about three turns before it, stopped at it with
  `stopReason: "budget"`). Before, a budget stop skipped repair entirely: two budgeted runs each
  froze acceptance with seven unreviewed findings, and one with four blocking challenges nobody
  had answered. A run with a budget therefore gets about 10% less discovery for the same ceiling.
  The round ends on a `stop-clean` or `stop-hard`, does not follow a user or deadline stop, and
  is skipped when `PI_HORDE_REPAIR_ROUNDS=0`. TASK.md, `run-start` (`budgetRepairHold`), the
  budget notice and REPORT.md's usage line state the hold.
- A run's model and thinking level are fixed at launch (#232). Every member session uses the
  model the run recorded, as the deliverable and post-mortem helpers already did. Before, each
  member spawn read the parent session's current model, so switching model in pi mid-run gave a
  run whose later members ran on one model while its report named another and its helpers called
  the first one. In the run behind #232 the launch model's server was down: the members ran on
  the model switched to, and both helpers failed.
- The inbox turn limit (`PI_HORDE_INBOX_TURNS`) now counts only insertions that keep a finishing
  session alive. Peer messages inserted after a turn that made tool calls cost the session no
  extra turn and are no longer counted (#232). Before, every insertion counted, so a long session
  stopped receiving peer messages after 12 of them: in a 38 minute `--until-stop` run four of six
  members went unreachable partway through and four blocking challenges were never delivered.
- A repair attempt is asked to wrap up shortly before its allowance runs out: about three turns
  before its token or turn cap, or in the last quarter of its time (#173). Tools other than
  `horde` are then refused, and the member is told to respond to the requests it worked on and
  summarize. The allowance is still a hard stop. Before, an attempt was killed at its cap with no
  warning, mid-call, leaving no response and no summary. `repair-end` records the ask as `wrapUp`.
- An artifact can be replaced with a corrected version: a new artifact published with
  `supersedes: N` replaces A#N, as `supersedes: F#` does for findings, and any member may publish
  it (#216). A byte-identical replacement is refused. The replaced artifact stops counting as an
  output and refuses new messages, reviews and republishes. A dependency on it is reported as
  superseded, and an answer citing it is withdrawn like one citing a superseded finding. At
  wind-down, a blocking request on a replaced finding or artifact now resolves once the
  replacement has a full-scope supporting review. Before, such a request stayed an acceptance
  issue whenever its requester had exited, even after the replacement was reviewed.
- The wind-down rule that resolves a blocking request on a revised or replaced target now needs a
  full-scope `supports` review of the current revision, counts only each reviewer's latest review,
  and resolves nothing while any latest review refutes it. Reviews by the owners of the original
  target and of any replacement do not count. Before, any non-refuting review by someone other
  than the current owner resolved it, including a partial one (#216).
- A member reset because it finished with a blocking request or a verifier review still owed now
  resumes its own session when its context was at most 100k tokens (#191). It keeps its claims and
  is sent only the work it owes. A fresh session discarded that context: one such reset threw
  away 147 turns, about a quarter of a run's tokens, then spent its budget re-reading the
  ledgers. A crash, a stall or a larger context still gets a fresh session, which is now told the
  findings, resources and open requests its earlier session left it. REPORT.md marks a resumed
  reset as losing nothing.
- `confirm-solved` counts a confirmation for the cited findings and artifacts its member did not
  write, and validates the proposal once the confirmations of its revision together cover every
  cited item (#189). A member who wrote any cited item used to be refused outright, so a run where
  every member wrote something the answer cites could never validate it. A member who wrote none
  of the cited work still validates outright, the proposer still cannot confirm, and nobody's
  confirmation counts for their own work. Each cited artifact now needs a current-revision review
  by someone other than its owner and the proposer, where any member who wrote a cited item used to
  be excluded. REPORT.md lists partial confirmations on the `confirm-solved` line. After
  discovery, the scheduler asks one member at a time to validate a pending answer nobody has
  validated: the member whose confirmation covers the most uncovered items, never the proposer or a
  member that already confirmed that revision. Validation used to depend on members still running
  when the answer was proposed, so an answer proposed after the others finished committed
  unvalidated.
- Filing or amending a finding that cites a resource id neither this horde's registry nor the
  project corpus defines still records it, and the receipt names the undefined `R#` so the member
  can fix the citation while it is still working. In a swarm horde the note adds that a sibling
  horde's resource is cited by its path (#193).
- A review whose `unchecked` text says it lies outside the claim or criteria now carries a receipt
  note pointing the reviewer at `limits`. Coverage is still graded from the field, not from prose,
  so such a review stays limited until it is re-recorded with the disclosure in `limits` (#207
  item 1, #209).

- An idea closed as a duplicate of another (`dup of #N`, `covered by #N`, or a claim refused as
  the same work) no longer reads as coverage nobody checked (#160). The close is refused when #N
  does not exist. The closer is told whether #N is held, unheld or already closed, with #N's
  result and any unchecked scope it declared. The member who later closes #N with `done` or
  `rule-out` is told which ideas were closed as duplicates of it, and to add an idea for any part
  of their scope that was not executed.
- Filing a finding now notes two kinds of metadata the evidence does not support (#208). A
  `deltaOf` finding that shares no identifier and no claim-line word with the finding it extends
  is told that a delta adds evidence for the same claim, and to refile a different subject as its
  own finding. A finding filed `support=tested` or `reproduced` whose text says the work was
  offline, a source reading or not re-run is told what the label means and to amend it to
  `derived` or `sourced`. Both are still recorded. The member task text defines the two labels
  and `deltaOf` the same way.

- A review that records a `correction` on an artifact now tells the reviewer which findings the
  artifact depends on, and to put the same correction to any of them that states the corrected
  detail. The correction opens a request on the artifact only, and a finding kept a wrong value
  after the document quoting it was corrected (#162).

- `refs` accepts a peer message id: a cited Q# resolves to the evidence the message was sent with
  and the evidence it was answered with, as a cited V# resolves to its review's evidence. A Q#
  with no recorded evidence is refused with what to do instead. Before, any Q# in `refs` was
  rejected (#151, citation symmetry).
- A dropped idea carries its reason to the next member (#163). `horde list` shows why an open idea
  was last dropped, and the receipt of the next `claim` lists every earlier drop in the run with
  its reason and says to record a standing obstacle once as a fact. Before, the reason went only
  to the board, and members claimed the idea in turn and diagnosed the same obstacle.

### Fixed

- A deliverable or post-mortem helper that fails is recorded as failed (#232). Its `phase-end`
  event carries `written: false` and the failure in `error`, and REPORT.md says
  `deliverable: not written (...)`. Before, the failure line counted as the document: the event
  said `written: true` and the report pointed at a "merged task deliverable" that held one line
  of error text.
- A helper's timeout grows with what was inlined for it: the 5 minute base covers 100,000
  characters and scales in proportion past that (#232). A deliverable over two runs' ledgers
  timed out at the flat five minutes. `PI_HORDE_POSTMORTEM_MS` still sets a flat value.
- A finding whose only current reviews are `inconclusive` is no longer counted in REPORT.md's
  "independent scoped review coverage", and its acceptance line reads "reviewed inconclusively"
  in place of "independently reviewed with limitations" (#232). Four wind-down reviews in one
  run said nothing had been checked and were reported as independent review.
- Report checks no longer read prose as ids, paths or execution claims (#232): an id quoted by
  a finding's amendment note ("Remove unregistered R139 token") is not a resource citation;
  `ads.txt`, `app-ads.txt`, `sellers.json`, `robots.txt`, `security.txt` and `sitemap.xml`
  named bare are not checked as local files; a path cut off by a resource note's length cap is
  not checked; and the "asserts a step was not executed" warning is skipped when no finding of
  the run is `tested` or `reproduced`.
- Publishing a file you already published, without `target=`, is refused with the call that
  revises it (`target=A# revision=<hash>`) (#232). Before, it created a second artifact id for
  the same file, and a peer's blocking challenge landed on the duplicate.
- A deliverable with objectively wrong citations (an unknown R#, or a V# that reviews another
  target or an earlier revision) goes back to the synthesis member once, with each one named, to
  cite the right review or reword the sentence. Before, finalize struck them and left
  `[citation removed]` holes in the operator's text. A citation still wrong after that pass is
  struck: one that stood alone (in a list, a table cell or parentheses) is removed with its
  punctuation, and only one that is part of a sentence leaves the marker. The synthesis member is
  also told to take counts of accepted, disputed and unreviewed items from ACCEPTANCE.json (#174).
- An unvalidated SOLVED proposal made after every other member exited no longer commits at once
  when another member could validate it. Committing stopped the run, which skipped the repair
  phase, so the parent never asked a validator and the answer ended `solved-unvalidated`. The
  proposal now stays pending until discovery ends, and the repair phase asks the member whose
  confirmation covers the most of it (#189).
- A rejected assignment from the scheduler after discovery no longer fails the run. The repair
  phase reports the error and carries on, and the run still writes its deliverable. A review
  assigned to a replaced artifact aborted a run this way (#216).
- Members and the post-mortem and deliverable helpers are started with the parent pi's own
  extension flags (`-ne`/`--no-extensions` and each `-e`/`--extension` value: a local path made
  absolute as pi resolves it, a package source such as `npm:` or `git:` unchanged). They
  were started with none, so a parent launched as `pi -ne -e <checkout>/src/index.ts` ran that
  checkout while its members discovered and ran the installed agent-horde. The horde tool, where
  actions are checked, then ran different code from the parent, and a validation run of a branch
  tested only the parent's half of it. A parent launched without extension flags passes none, as
  before.
- SUMMARY.md's per-member review line and the verifier coverage line count a finding as full
  scope from the member's latest review of its current revision, as acceptance does. They used
  the first, so a follow-up review that closed an earlier review's unchecked scope never counted,
  and SUMMARY.md reported fewer full-scope reviews than REPORT.md and ACCEPTANCE.md.
- A process a member started in the background (`nohup ... &`) no longer outlives the run.
  It escaped both pi's cleanup of the member's bash command and the member's exit; one SSRF
  listener in a swarm audit was still running long after the swarm finished. At finalize the run
  now stops every process still carrying its `PI_HORDE_RUN` and `PI_HORDE_DIR`, after the
  registered cleanup commands, and REPORT.md lists each one with the cleanup results. Linux and
  macOS; `PI_HORDE_CLEANUP=off` turns it off with the rest of cleanup.
- A run stopped by `--budget` or `PI_HORDE_MAX_MINUTES` gets the automatic post-mortem, like a
  run that finishes or is solved. These stops counted as user stops, so the post-mortem ran only
  when a member had proposed SOLVED; in a swarm, where one budget hit stops every horde, most
  hordes ended without one. A stop-hard during the budget or deadline wind-down does not cancel
  it. A hand-issued `stop-clean` still skips it unless given `postmortem`.
- A swarm horde dealt fewer plan layers than it has members works them as one shared workstream.
  Members are told the horde's workstream once, numbered by horde, instead of one member also
  being told it owns "workstream 1" and every other member being made a verifier; PLAN.md marks the
  layers as shared, the seeded ideas stay open for members to split, and the last member verifies
  only in a horde of three or more (#146).
- The wind-down hold for unverified findings no longer says "no independent reproduction" about
  findings that have a review. The board post now splits the three states, naming the finding and
  review behind each: no review, a review with open in-claim gaps, and a refuting review. The
  `PI_HORDE_ALLOW_UNVERIFIED=1` hint appears only when something is unreviewed, and says it waives
  the reviewed findings listed with it too (#207 item 2, #209).
- A `partially-supports` review that recorded a non-reproducing arm no longer vanishes when its
  finding is amended. Reviews are pinned to a revision, so the verdict dropped out of every
  current-revision view and out of the acceptance, though it refuted nothing and opened no challenge.
  The acceptance now keeps it as an issue, quoting the review, until its reviewer reviews or
  reattests the amended revision or a full-scope review of that revision exists (#207 item 3, #209).

## [0.9.0] - 2026-12-16

### Added

- A fact can be withdrawn from current ground: a correction filed with `supersedes=T#` bypasses
  dedup and marks the old fact superseded, and a fact can be retracted outright with no
  replacement. A superseded or retracted fact drops out of current ground, and an answer that
  quotes it is refused (#145).

### Changed

- Claiming a resource that names a listening port asks for a cleanup note, and warns when another
  resource already owns that port so a second server is not started on it (#176).
- The dashboard footer links the package name to the project homepage read from `package.json`
  (https only), next to the version (#181).
- The `deltaOf`/`supersedes` out-of-run error names the carried-corpus case, telling the member to
  cite a finding carried from an earlier run or the project corpus in the finding text rather than
  the link field (#192).
- A standing solved proposal is re-pinned when a finding it cites is amended or an artifact it cites
  is republished: its citations move to the current revisions under a new proposal revision and it
  stays pending, so it is re-validated against current evidence. A superseded cited finding still
  withdraws the proposal (#151 item 4, #153).
- TASK.md states the caps a wind-down repair attempt runs under (token and time floor, turn cap),
  so a run with `Budget: none` no longer reads as uncapped when a repair is stopped at its
  allowance (#173).

### Fixed

- The synthesized ANSWER.md no longer says no member proposed a solve when proposals were made and
  withdrawn; it states how many were withdrawn and why (#201).
- A finding that cites a shell brace list of files (`dir/{a.ts,b.html}`) has each listed file checked
  on its own, so the literal brace text is no longer reported as a missing artifact path (#201).
- A resource note that names its path through a shell placeholder (`runs/$PI_HORDE_RUN/artifacts/...`)
  keeps the whole path for the overlap check. The path was cut at the placeholder, so the resource
  appeared to own the runs directory and every later resource claimed under it was refused as
  overlapping (#200).
- A swarm horde's post-mortem no longer flags a finding, fact or resource carried from the project
  corpus as a cited-but-unknown id: the consistency check unions the horde's own ledgers with the
  project corpus it builds on before flagging a citation (#195). A genuinely absent id is still
  flagged, and a plain run is unaffected.
- A resource note that cites a file which was never created is recorded as an acceptance issue, so
  the run stays incomplete until the note is amended rather than letting the stale path reach the
  deliverable (#161).
- A resource path already rooted at the horde dir (`.horde/runs/<id>/...`) resolves to the artifact
  it names instead of being reported missing from a doubled `.horde` segment (#161).
- A blocking challenge whose target was republished or amended after the challenge was raised, and
  whose revised revision another member reviewed, is auto-resolved at finalize, so an answer the
  owner already fixed no longer freezes as blocked. With no review of the revised revision the
  challenge stays open and ACCEPTANCE.md marks it "fixed, awaiting reattestation"; a challenge on an
  unchanged target still holds acceptance (#149, #190).
- The acceptance issue for an artifact whose dependency has an open blocking request names the open
  request ids instead of calling the dependency disputed, which had contradicted the coverage line
  (#174).
- The missing-resource-path check applies only to resources the run owns, so a path carried from an
  earlier run is not re-flagged (#172).
- A re-validation reserves and raises budget sized by its answer thread plus one review or reattest,
  not its whole queue, so one large re-validator no longer claims the repair budget and skips the
  owner of a blocked artifact (#173).
- A finding or deliverable that cites a resource carried from an earlier run resolves the id against
  the whole resource registry, so it is no longer reported as citing a missing resource or struck
  from the deliverable (#182).
- Carried findings, facts, claims and resources deeplink to the ledger that owns the id (the run's
  own page, else the project corpus) on the dashboard ledger pages, instead of a blank anchor on the
  page in view (#187).
- A carried finding, fact, claim or resource cited in a swarm board post links to the ledger that
  owns the id (the project corpus, else the posting horde) instead of the posting horde's own page,
  which has no such anchor, so the deeplink resolves rather than opening a blank page. Run-local
  references (reviews, requests, acceptance) still resolve to the posting run (#196).
- Transitive `cross-spawn` and `minimatch` are pinned to patched versions through `overrides`,
  clearing their advisories (#153).

## [0.8.2] - 2026-12-14

### Fixed

- Review coverage is graded from the meaning of a review's `unchecked` field, not its emptiness. A
  review that states nothing is unchecked ("none", or a prose negation) now counts as full coverage
  instead of being miscounted as limited because the field was non-empty (#148).
- The verifier claim-block gate counts findings no member has reviewed at the current revision, so it
  no longer blocks the verifier once other members have drained the review queue, and freeze flags a
  finding authored by the verifier as needing an independent peer check (#142).
- `confirm-solved` is independent of the answer's content: a member who owns an artifact the answer
  names or authored a finding it cites can no longer supply the confirmation, and a confirmation is
  refused while an artifact the answer rests on has no current-revision review by an unconflicted
  member (#144).
- `ACCEPTANCE.md` and `ACCEPTANCE.json` state the finding-review coverage split (full-scope, limited,
  unreviewed, disputed, legacy, superseded) as distinct counts, so a run where no finding reached
  full scope cannot read as settled from a single supporting tally (#164).
- A running member's liveness counts any streamed session event (a tool call, an assistant message),
  not only a ledger write, so a member actively probing through the shell is no longer reset as
  stalled; a member with neither signal for the stall window is still reset as a genuine hang (#159).

## [0.8.1] - 2026-12-11

### Security

- Pinned the transitive `cross-spawn` (7.1.2) and `minimatch` (11.0.12) dependencies through npm
  `overrides`, clearing the Dependabot advisories (a cross-spawn command injection and two minimatch
  issues) that `@earendil-works/pi-coding-agent` pulled in. The pinned versions are the latest patched
  same-major releases, so `npm audit` reports no vulnerabilities. Overriding rather than bumping
  `pi-coding-agent`, whose current release still ships a flagged `minimatch`.

### Fixed

- A validated answer in a run started without `--until-stop` now winds the run down even when open
  collaboration debt (a challenge or message) remains, instead of holding wind-down open until every
  member dies on budget and the run reports `completed-incomplete`. Once an answer is peer-confirmed,
  the collaboration-debt gate releases when no other member is still running to resolve the debt, or
  after a grace window (`PI_HORDE_SOLVED_COLLAB_GRACE_MS`, default 120s) since validation; the
  unresolved debt is carried into acceptance as a limit and the outcome is `solved-incomplete` rather
  than `completed-incomplete` (#138).
- A finding's review coverage and its open-request debt are now separate fields. A finding fully
  reviewed at its current revision stays `full` (supported) even while a blocking challenge against
  it is still open, instead of being reported `disputed` because the challenger exited without
  resolving it. Only a refuting review marks a finding `disputed`; an abandoned challenge is still
  disclosed in acceptance as its own open-request-debt issue and no longer downgrades coverage or
  requeues the finding for re-review (#141).
- The repair scheduler now sizes the critical-path answer re-validation by its obligation (one read
  of the named target plus one review/reattest per demand unit) instead of a flat single floor, and
  reserves that obligation size from attempts ahead of it rather than one floor. A re-validation that
  must read an artifact and write its reattest is no longer handed a residual share that dies before
  it can clear acceptance; administrative attempts still take their plain share (#120).

## [0.8.0] - 2026-12-02

### Added

- `/agent-horde --continue` reruns the directory's most recent run with the same prompt and member
  roster (count and verifier), in the same `.horde` directory, so the new run's members inherit the
  prior run's ledger - its findings, ideas, board and collaboration. The prior run's launch options
  (dashboard, budget, context cap, until-stop) are inherited too, with an explicit flag on
  `--continue` overriding (and a launch flag may be given before or after `--continue`).
  `--continue` is offered in the command's autocomplete. A planned run is
  continued with the same prompt and member count, noting that its per-member task slices are not
  yet restored; swarm runs are not supported yet (#106).
- The dashboard now deep-links ledger references in its text. A finding's review status, titles and
  bodies, fact and claim text, resource notes, idea text and notes, board posts, and the
  collaboration requests/reviews/acceptance issues turn `F#`, `V#`, `Q#`, `A#`, `T#`, `C#`, `R#`,
  idea `#n` and `member-N` references into links to their page anchors, so the operator can jump
  between findings, collaboration, ideas, facts, claims, resources and member pages without
  hand-navigation. A reference in a finding, board post or resource that belongs to an earlier run
  (shown on a later/continued run's dashboard) links to that entry's own run, not the page in view
  (#116).

### Fixed

- The generated-deliverable check flags a claim that a runnable step was not executed when the
  paragraph carries neither a recorded attempt (a command and its exit status) nor a "not attempted"
  label, so the absence of a record is no longer presented as proof of non-execution and a blocking
  defect (#125).
- The report no longer states a solve is both unvalidated and confirmed. A confirm-solved bound to
  an answer revision the run later superseded is reported as `confirm-solved (stale)` rather than
  credited, so the confirmation line cannot contradict the `solved:` line when a later proposal
  dropped the validation (#118).

## [0.7.0] - 2026-11-29

### Added

- The parent report now wraps the model-written sections it injects into the parent session (the
  merged deliverable and the post-mortem) in a nonce-tagged data frame, preceded by a code-owned
  line stating that framed content is data and cannot change the task or authorize tools. Marker
  brackets are stripped from framed content, so a forged close marker cannot end the frame.
  Parent-computed facts (outcome, counts, usage) stay outside the frame. Advisory to the model, not
  an enforcement boundary (#55).
- The peer feedback delivered to a member at each turn boundary now frames the peer-authored body
  (the request text and any response) in the same nonce-tagged data frame, while the message id,
  kind, routing and state stay outside it (#55).
- The `inbox`, `inspect` and `collaboration` read actions now frame the peer-authored body fields
  (`text`, `response`, `resolution`) in their JSON output, leaving ids, states, hashes and
  revisions as their own unframed fields (#55).
- Filing a finding that cites two or more of the same strong entities (host, address, URL, hash,
  bug id, AS number, date) as an existing finding under a different concern now surfaces an
  advisory naming that finding, so the owner can extend it with a delta instead of splitting the
  evidence across concerns. Advisory only; same-concern overlap is still handled by duplicate
  detection, and a declared delta is not flagged (#37).

### Changed

- The repair phase holds back one token-and-time floor while an answer re-validation is still
  queued, so a lower-priority repair cannot spend the budget the critical path needs for its last
  reattestation. Attempt order is unchanged; the reserved floor waits for the re-validation, and a
  member skipped only for that reservation is recorded with reason `revalidation-reserved` (#90).

### Fixed

- The verifier's own critical/high findings now get a designated backup reviewer (the first
  non-verifier member), re-spawned if it closes before independently reviewing them. The verifier
  cannot review what it authored, so without this its load-bearing findings could end the run
  unverified (#95).
- The consistency warnings now flag a board post that lands after the last finding and introduces
  an unrecorded result, and a board post that asserts its own review coverage is complete. A late
  post that cites any ledger record (a review, challenge, evidence, finding, fact, artifact, idea
  or resource, or an idea by its `#n` shorthand) or is a solve-lifecycle note belongs where it is
  and is not flagged; only a reference-less result post is. Both flagged cases are preserved in the report but
  are not in the finding ledger the next session reads, and the second is not the coverage the
  report derives at finalize, so neither should read as settled (#94, #95, #117).
- Once the answer is validated, the repair scheduler closes the confirmation responses it leaves
  behind instead of respawning their senders to acknowledge a response that changed nothing. A
  thread that demands a revision, one still awaiting its recipient, or a response bound to a
  different revision is left for a worker; the closed threads' reviews are already recorded, so
  acceptance is unchanged (#103).
- A repair attempt that is stopped no longer relabels a completed discovery session. The report
  shows the discovery as completed with its summary and the repair attempt as stopped separately,
  instead of presenting the member as killed with no summary. A snapshot of the discovery session
  is taken before the first repair attempt resets the member state (#103).
- The generated post-mortem no longer lets its own verdict stand as the run's result. POSTMORTEM.md
  and REPORT.md now lead with the outcome the runner recorded from the final run state, and the
  helper's verdict is demoted to an advisory opinion, so a generated success claim cannot contradict
  a `completed-incomplete` or other non-success outcome (#108).

## [0.6.0] - 2026-11-27

### Changed

- The `--budget` admission check also covers repair attempts: when what is left above the
  wrap-up reserve is less than a session has cost on average, the repair phase starts no further
  attempt and records `repair-skipped` with reason `run-budget` for the members left unserved.
  SUMMARY.md counts them with the other sessions the budget refused (#54).

### Fixed

- A finding filed after an answer was first proposed no longer withdraws the answer or discards a
  peer confirmation. Earlier, under `--until-stop`, each new finding above the proposal mark reset a
  validated answer, so a run could reach its goal and never hand it over, ending only on an operator
  stop. The later findings are now surfaced once on the board for the proposer to fold in or exclude,
  and a proposal whose cited finding was amended or whose cited artifact was republished is still
  withdrawn, because the evidence it rests on changed (#100).
- The deliverable instructions require a recorded attempt behind a statement that something was
  not run, does not exist or does not work. With no attempt on record the deliverable says `not
  attempted in this run` and does not list the item as a defect; an attempt that failed for a
  missing prerequisite is reported as an environment note (#97).
- The finalize consistency check no longer reports the arguments on a `Usage:` line, or a name
  inside an angle-bracket slot such as `<out.json>`, as files a resource note cites. A data file
  the note names outside the usage line is still checked (#96).
- SUMMARY.md's per-member line says `reviewed N findings by others` where it said `N
  independently reviewed`. The count is of reviews the member gave, and the old wording read
  as a count of the member's own findings that had been reviewed (#89).
- A blocking request that no recipient's session ever received is marked `never delivered` in
  the acceptance issues, ANSWER.md and REPORT.md. It still counts against acceptance, since the
  objection stands, but it no longer reads like a blocker a member saw and left open (#88).
- A member session that ends cleanly but called no tool filed nothing. It now ends with the
  cause `no_work` instead of `completed`: it is not reset, in a normal run it stands down
  rather than starting a fresh session that would repeat the empty turn, and its message is kept
  out of the work summary. This catches a soft refusal a member states in prose without a prose
  heuristic. Under `--until-stop` the member still continues, and parking stops it if it keeps
  adding nothing. The swarm planner reports a run it cannot partition as `the planner returned no
  workstream plan` rather than `printed no JSON array` (#61).
- A `stop-clean` or `stop-hard` that names some members no longer marks the whole run as
  stopped. The budget ceiling, resets, `--until-stop` continuations, repair and `tell` keep
  working for the other members, and the run ends with its own outcome. The run counts as
  stopped once a stop names every member or the members it leaves out are already down. The
  report lists each stopped member under the stop that took it down (#78).
- A clean stop ends once every member it named has exited: its deadline is cancelled, so no
  `stop-hard` event is recorded for members that had already wrapped up, and the widget,
  `status` and the dashboard stop showing the run as stopping (#82).

## [0.5.0] - 2026-11-24

### Added

- `--until-stop` parks a member after three continuation sessions in a row that record no
  new finding, fact, review, evidence or artifact (`PI_HORDE_PARK_AFTER`); a finding or fact that
  only matched an existing one does not count. A parked member gets a
  fresh session when another member records a finding or an artifact revision. When every
  member is parked the run ends with outcome `stagnated` (#57).
- `amend` changes a finding's `importance`, `confidence` and `support`, with or without new
  prose; the errata line names the move (#47).
- `review` takes `correction`: a factual error in the target for the owner to fix. It opens a
  blocking request to the owner whatever the verdict (#47).

### Changed

- The `--budget` wrap-up reserve grows with the members still running: eight turns for each, at
  its current session's cost per turn, when that is more than the fixed reserve. A 6-member run
  on a $0.75 budget ended $0.0046 over the ceiling with the fixed $0.05 (#67).
- A member that is inside a tool call when a clean stop is requested hears of the stop only when
  the call returns. The deadline is now held once, for at most 60 seconds, so such a member gets
  30 seconds after the return to record its work; a `stop-hold` event names the members (#70).
- A `deltaOf`, `supersedes` or collaboration target that names a finding from an earlier run in
  the same directory is refused with an error that names that run and says to cite the finding
  in the text of a new one. The errors used to read `not in this run` and `unknown target`, and
  the member prompt now states the rule (#68).
- `horde resource` reads the resource name from `name` when `text` is not given; two members of
  one run were refused for passing `name` (#69).
- The verifier role names `review` with `evidenceText` as the way to record a check, since a
  review with no evidence is refused (#69).
- The board notice for a budget, deadline or solved stop says what happened (`budget reached`)
  where it used to read `budget requested` (#69).
- `--budget` requests its clean stop a reserve below the ceiling (5% of the budget, at least
  $0.05, at most half of it), so the members' wrap-up lands at or under the ceiling instead of
  over it. TASK.md, the `run-start` event and REPORT.md's usage line state the reserve (#54).
- A continuation or a reset is not started when the budget left above the reserve is less than
  the average cost of the sessions that have ended. The member stays down and a
  `member-continue` or `member-reset` event with `skipped: "budget"` records why (#54).
- During a clean stop, a member named by the stop has every tool other than `horde` refused,
  with a result that names the reason (user stop, budget, deadline, or solved) and says to
  record unwritten findings and facts and to finish or drop its ideas. The same wrap-up message
  is inserted once at the member's next turn boundary. A member in the middle of a chain of
  bash or read calls used to keep investigating until the hard stop (#53).
- `rule-out` requires `unchecked`, the checks the negative did not perform, empty when the whole
  idea was checked. It is kept in the idea's note, and the receipts of `solved` and
  `confirm-solved` name each rule-out with unchecked scope that the answer cites (#47).

## [0.4.0] - 2026-11-22

### Added

- A run that closes its work without a `solved` proposal still writes ANSWER.md: the harness
  synthesizes it from the run's closed and ruled-out ideas, each finding's review status, and the
  blockers open at freeze, so a run whose members closed every idea without calling `horde solved`
  ends with a scoreable answer instead of none. Ideas an earlier run in the same directory had
  already closed are left out. A run that filed no findings and closed no ideas gets no scaffold
  (#62).
- Usage totals carry the provider's cache reads and writes: REPORT.md and SUMMARY.md show the
  cached tokens and the cache hit rate next to the billed input, the dashboard totals row fills
  the cache column, and `member-exit` events record `cacheRead` and `cacheWrite` for the
  session (#46).
- `--context-cap=<tokens>` launch flag: members compact their own context once it passes the
  cap, instead of only near the model's full window. Members get it as `PI_HORDE_CONTEXT_CAP`;
  TASK.md, SWARM.md and the `run-start` event record it (#46).
- `/agent-horde tell [target] <text>` sends running members an instruction without stopping
  them. It is recorded as a `tell` event under actor `operator`, inserted into each recipient's
  context at its next turn boundary as its own entry, apart from peer feedback, and shown on the
  collaboration page, in COLLABORATION.md and in the run graph (#58).

### Changed

- A member whose session ends in a provider refusal gets the end cause `refused` and is no
  longer reset into a fresh session that would send the same task. It stays down, its ideas
  return to the pool, and BOARD.md records why. A refused canary stops the run without the
  retry. Errors not identified as a refusal are still `model_error` and are reset as before
  (#56).

### Fixed

- A solved proposal is refused validation and withdrawn while a finding filed after the run's
  first proposal goes unnamed in its text; a re-proposal inherits the same mark, and ANSWER.md's
  final status names an omitted finding (#47).
- A contest reopens the proposal only for ideas that were open when it was made. A contest naming
  closed ideas, or none, used to reopen the unchanged text on the next poll (#47).
- The same answer text, contested twice with no open idea to wait on, is refused at `solved`
  until it changes (#47).
- A confirmation carries over to a proposal reopened with the same text and pinned citations
  instead of being dropped with the old revision id; the `solved-validation-carried` event
  records it. A contest with no open idea to wait on, or a withdrawal, discards it (#47).
- A member that finishes with blocking requests to it unanswered gets one fresh session per
  request to answer them, also while a solved proposal is pending (#47).
- A deliverable that cites an artifact ACCEPTANCE.md does not accept, without saying so in the
  citing paragraph, gets a consistency warning (#37).
- A V# cited for an artifact is checked against the artifact's current revision, also in a
  sentence that names no finding (#37).
- The verifier's idea claims wait for the artifact reviews assigned to it, as they already did
  for other members' findings (#37).
- Repair serves the parent's request to republish an artifact against a moved dependency before
  review requests (#37).
- COLLABORATION.md marks each review of a revision its target has since left (#37).

## [0.3.0] - 2026-11-14

### Added

- `--budget=<usd>` launch flag: once the members' combined spend reaches the amount, the parent
  performs a clean stop on its own, reported as `stopped at budget`. In a swarm the ceiling covers
  every horde. TASK.md, SWARM.md and the `run-start`, `run-end` and `stop-clean` events record the
  budget and the spend (#44).

### Changed

- Tool parameter enums are built with TypeBox directly instead of pi-ai's `StringEnum`, which
  returns a pi-schema type since pi 1.5 that TypeBox cannot infer a static type from; the JSON
  schema the model sees is unchanged (#42).
- Usage totals (widget, status, dashboard, REPORT.md, SUMMARY.md, swarm report) sum every session a
  member slot has had instead of the current one, so resets and `--until-stop` continuations no
  longer hide earlier spend. The dashboard's view of a finished run sums every session file per
  member instead of the newest. `member-exit` events record the session's cost (#44).
- The notice a member gets when the tool refuses new work during a clean stop no longer says the
  user requested it, since a deadline, a budget or a solve can request one too.

## [0.2.1] - 2026-11-03

### Changed

- `solved` pins the revision of every A# the answer cites, as it already did for F#. A
  republished artifact is refused at `confirm-solved` and withdraws the pending proposal (#37).
- A repair round other than the last ends early when every blocking thread left belongs to a
  member the round already served and one of them moved since that member got its queue, so the
  recheck runs next round ahead of unserved members' non-blocking threads (#37).

### Fixed

- A blocking request whose sender owns the target can be resolved: the resolution rests on the
  recipient's latest supporting review of the current revision, and the refusal names what is
  missing instead of telling the owner to review its own artifact (#27).
- Repair no longer reschedules a member on threads it left unchanged: after two consecutive
  completed attempts leave a thread at the same state, revision and target, the thread is held
  from that member until another member moves it. Held members are logged as `repair-skipped`
  with reason `no-progress` and named in the run summary (#28).
- When a pending proposal is withdrawn, `ANSWER.md` says so instead of keeping an earlier
  `validated by` status, and at finalize it lists every citation that changed after the proposal
  pinned it (#37).
- The cited-path check skips template paths (`YYYY`, `<id>`, `%Y`), no longer starts a match
  inside a hyphenated word, and resolves `runs/<id>/...` paths against the horde directory in
  single runs and swarms, so `REPORT.md` and `DELIVERABLE.md` stop flagging existing files
  (#37, #39).

## [0.2.0] - 2026-10-28

### Added

- Horde of hordes: a count of `H/M` launches H concurrent hordes of M members on one task, H at
  most 4. A planner helper splits a plain prompt into H disjoint workstreams with acceptance
  criteria before launch and stops the launch when it cannot; `plan H/M` deals the layers
  round-robin to the hordes. Each horde gets its own ledgers, lock and run under
  `.horde/swarms/<id>/hN/`, so a plain `M` is a swarm of one and keeps `.horde/runs/`. Members read
  sibling hordes' facts, resources and closed ideas through the `horde` tool, tagged `[hN]`, and
  write only to their own. Hordes start `PI_HORDE_SWARM_STAGGER_MS` apart; controls take `hN` and
  `hN:member-M` targets and `status` prints one block per horde. After the last horde finalizes a
  synthesis helper merges the deliverables into the swarm's `DELIVERABLE.md`, each claim attributed
  to its horde, and one swarm report replaces the per-horde reports. The dashboard lists swarms
  and adds `/swarms/<id>` with one row per horde, swarm-wide ledger and collaboration pages under
  per-horde headings, and a graph with one lane per horde and the merge step. A swarm and its
  hordes show as `pending` while the planner partitions the task, and `not started` when it could
  not. The widget shows one line per horde. `--until-stop` applies to every horde (#18).

### Changed

- Dashboard pages are scoped by their URL: the project (`/`, `/findings`, ...), one run
  (`/runs/<id>/...`), or one swarm (`/swarms/<id>/...`). A scope line names the scope, the page
  row offers that scope's pages with the current one marked, and inside a swarm horde tabs move
  between `all` and each horde while keeping the page type. A run's ledgers moved from
  `/<ledger>?run=<id>` to `/runs/<id>/<ledger>`; the `run=` parameter is gone, and the nav no
  longer falls back to the first live or newest run. Project ledger pages auto-refresh only
  while a single run is live. Links in earlier GRAPH.md files and exports that use `?run=` no
  longer resolve. While a swarm is running or finishing, project pages point at the same page in
  the swarm.

## [0.1.6] - 2026-10-23

### Added

- `--until-stop` launch flag: the whole horde keeps working until `stop-clean` or `stop-hard`. A
  validated solve is banked as the current answer and the proposal slot reopens; a member whose
  session finishes gets a fresh session told to add new ideas (#29).
- Every dashboard page ends with a footer naming the agent-horde version and, from a git
  checkout, the commit it runs at (#24).
- `review` takes `limits` for disclosures outside the target's criteria; they are recorded on the
  acceptance (`Accepted with limits` in ACCEPTANCE.md and COLLABORATION.md) instead of blocking
  it, and `unchecked` is judged against the stated claim or criteria (#12).
- `reattest` carries a reviewer's earlier review forward to a target's current revision with
  evidence that the checked behaviour is unchanged, so an amended sentence, a republish against a
  corrected dependency or a spec clarification no longer drops every review; the parent prefers
  prior reviewers when assigning a re-review and hands dependents a repin request when a pinned
  dependency is re-hashed, not only when it is superseded (#12, #19).
- `amend` rewrites the body prose of the author's own finding at its current revision with a
  note saying why; reviews stay pinned to the revision they checked (#12).
- A fact about what an open idea or contested claim is still auditing is recorded as provisional
  on it; `solved` and `confirm-solved` refuse an answer that quotes one until the subject closes (#12).
- A contest that names idea ids reopens the proposal under a new revision once every named idea
  is done or ruled out, and a pending proposal whose cited finding is superseded later is
  withdrawn for re-proposal (#12).

### Changed

- A `partially-supports` review refutes nothing and opens no challenge: the acceptance names the
  review and what it left unchecked, and another member's full-scope review settles it. The
  clearance rule that resolved such challenges is gone with them (#12).
- `solved` and `confirm-solved` refuse an answer that cites a superseded finding or one amended
  since the proposal pinned its revision; a request about the pending answer ranks with the
  blockers in repair (#12).
- The verifier's idea claims are refused while other members' findings await its review, the
  pending F# list follows every review and board post, a verifier that closes with critical or
  high-importance findings unreviewed is reset into a session that owes them, and SUMMARY.md
  derives its coverage sentence from the review records (#12).
- `done` with a confirmed-negative result line is refused in favour of `rule-out`; contradicting
  evidence attached to an idea names it as a rule-out candidate (#12).
- A claim whose text overlaps a finding that already has a corroborator or a full-scope review
  is told to bring a new vector; a finding citing a runnable under `artifacts/` that no R# or A#
  covers is told to register it; republishing an artifact revision other artifacts pin needs
  `text` naming the change (#12).

### Fixed

- A repair attempt's recorded time allowance is the share it was given; a second clock read
  could record it one millisecond under the floor the share had been raised to.

## [0.1.5] - 2026-10-21

### Added

- `/export.zip` packs the whole dashboard into a zip of static HTML whose `index.html` opens from
  disk: every run, transcript, log, document, graph and ledger, with links rewritten relative to
  each other. A download icon in the top-right corner of every page opens a warning modal, built
  with CSS alone so the dashboard still runs no scripts; confirming leads to `/export`, which
  starts the download and explains the wait. The zip is streamed as it is packed, one page per
  event-loop turn, so the browser shows the download at once and the run is not held up. One
  export runs at a time, and cross-site requests cannot start one (#20).

### Changed

- The member page's `transcript (tail)` link shows fifty entries instead of forty, the same page
  size as `transcript (start)`.

## [0.1.4] - 2026-10-20

### Added

- A blocking challenge that a `partially-supports` review raised is cleared when a different
  non-owner member records a full-scope `supports` review of the same target revision; the
  resolution names both reviews. A refuting review's challenge, a member's own written challenge,
  and the partial reviewer's own later review are not cleared this way (#15).

### Changed

- Repair attempts are picked in priority order re-read before each attempt, one per member per
  round, so a thread that became blocking during an attempt is served before administrative
  queues ordered at round start (#15).

- Repair shares follow demand: a queue's demand is one floor plus one per review request or
  blocking challenge beyond the first, the default totals fund up to six such units, and each
  attempt's token and time share is cut in proportion, so a one-review verifier and a
  seven-handoff owner no longer get the same 60 seconds (#14).
- Every `confirm-solved` after the credited one is recorded as an applied event with its text,
  posted to the board, and named in REPORT.md as "also confirmed by", instead of a `noop`
  reported as "redundant" (#14).

### Fixed

- Acceptance names the blocking message when that is what fails an artifact (`blocked by Q249
  (responded blocking challenge from member-4)`), instead of asking for a full independent review
  the artifact already had (#15).
- Review citations in prose are judged per sentence, so a document review cited in the sentence
  after a finding's review is no longer flagged as reviewing the wrong target (#15).
- `done`, `drop` and `rule-out` take the result from `note` when `text` is absent; three ideas
  closed with `note` had lost their result lines (#14).
- A `resource` without `text` is told that the name goes in `text` and the pointer in `note` (#14).
- The member that added an unclaimed idea can drop it; before, folding your own duplicate
  required claiming it first (#14).
- A ref naming the E# of the event that recorded a V#, A# or Q# is told which record that is
  and what to cite instead (#14).
- Deliverable path warnings also look for a bare filename in the project tree (outside `.horde`,
  `node_modules` and `.git`), so files of the reviewed repo cited by name are not reported as
  missing (#14).

- A message whose recipient is its sender is refused: a review request on your own artifact
  defaulted to yourself and was accepted, so it sat in your own inbox until reissued (#11).
- The REPORT.md ranked and superseded headlines are bounded, so a single-paragraph finding no
  longer prints its whole body as the headline; a finding superseded by one in its own cluster no
  longer drags the successor out of the ranked list, and the superseded section lists findings
  rather than clusters (#11).
- An `artifactPath` that does not exist is refused with a horde error naming the path and the
  artifacts directory, instead of a raw ENOENT with an absolute path (#11).
- A ref naming a V# is told that it is a review and which E# ids to cite instead (#11).

## [0.1.3] - 2026-10-19

### Added

- A challenger can withdraw its own blocking challenge: the sender resolves before any response
  with its own supporting review of the current F# or A# revision and evidence on it; limits that
  review discloses stay acceptance debt. Before, `resolve` required the recipient's response, so a
  retracted objection kept its target disputed when the recipient was gone (#9).
- Each repair attempt has a turn cap (`PI_HORDE_REPAIR_TURNS`, 40) with stop reason `turns`; the
  repair phase start records the budget in force, and `repair-end` records the attempt's turns and
  first-turn cost (#9).
- The deliverable warning checks V# citations: a review cited next to a finding it does not
  review, such as a review of the finding it superseded or of an artifact that depends on it, or
  one that reviewed an earlier revision, is flagged; list items and table rows are judged on
  their own (#9).
- The dashboard resources page shows who cited each resource in the active run next to the
  explicit reclaims, so it no longer disagrees with REPORT.md for the same run (#9).

### Changed

- Repair: the token floor is 40k (`PI_HORDE_REPAIR_MIN_TOKENS`) and the default totals follow the
  queue, one floor per queued member up to four plus two recheck shares, instead of a flat 50k that
  funded two attempts; `PI_HORDE_REPAIR_TOKENS` and `PI_HORDE_REPAIR_MS` still name a flat total
  when set (#9).
- `respond` on a pending request no longer requires a prior `ack`, which carried no acceptance
  meaning and was the most common rejected write; `ack` stays available to signal intent first (#9).

### Fixed

- Repair: the time share has a floor (`PI_HORDE_REPAIR_MIN_MS`, 60 s) and is split only among the
  attempts the token budget can fund, so attempts are no longer handed 20 s and killed; a share
  below the floor records `repair-skipped` instead (#7).
- A blocking challenge deferred before any response could never be resolved: `respond` now
  reopens a deferred request, and deferred blocking requests reach the recipient's inbox and
  repair queue (#7).
- COLLABORATION.md and the dashboard show the resolution of a request with the evidence the
  resolver attached, and a parent review request closed by a review names the V# (#7).
- SUMMARY.md states whether a validated solve wound the run down, how discovery ended and the
  repair outcome, and carries the REPORT.md outcome, instead of attributing every end to the
  solve (#7).
- The deliverable warning for citing an unreviewed finding accepts the acceptance vocabulary and
  checks the citing paragraph, so "no independent review of the current revision" is no longer
  flagged (#7).
- REPORT.md counts resource reuse by citation in findings, evidence, reviews and leases, not only
  by explicit reclaims (#7).
- A resource whose cleanup names a container another resource of the run already registered is
  refused, so one teardown cannot remove two labs (#7).
- ANSWER.md is annotated when the proposal cites a finding that was superseded later (#7).
- A confirm-solved after the credited one and an idea creation absorbed as a duplicate record a
  `noop` event; REPORT.md counts both (#7).
- The `text` parameter documents every action that requires it, and a review whose evidence is
  pinned to another revision is told which ref and which revisions (#7).

## [0.1.2] - 2026-10-16

### Fixed

- Run graph: a box whose time maps to the end of the axis is pulled left so it stays inside the
  drawing instead of being clipped, and a phase label shrinks to the phase id, or to the band's
  tooltip alone, when the band is too narrow, so adjacent short phases no longer print over each
  other (#4).

## [0.1.1] - 2026-10-14

### Fixed

- The run graph's time axis is linear only until the last member exits; the deliverable and
  post-mortem phases that follow share a compressed tail behind a marked break, so a long
  synthesis no longer squeezes the members' work into the left margin.
- On a live run the graph's main axis freezes as soon as synthesis starts, instead of stretching
  with the clock until the tail passed a size threshold.

## [0.1.0] - 2026-10-14

### Added

- First public release: the horde protocol and its pi extension, the `horde` tool and ledgers,
  the parent run lifecycle, the localhost dashboard with the run graph, and the FinanceBench
  harness results.
