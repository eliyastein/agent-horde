// #116: ledger references in dashboard text are deep-linked to their page anchors, so the user can
// jump between findings, collaboration, ideas, facts, claims and resources without hand-navigation.
import assert from "node:assert/strict";
import { createJiti, DEPS, PI } from "./harness.mjs";

const jiti = createJiti(import.meta.url, {
  fsCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": PI,
    "@earendil-works/pi-ai": `${DEPS}/@earendil-works/pi-ai`,
    "@earendil-works/pi-tui": `${DEPS}/@earendil-works/pi-tui`,
    typebox: `${DEPS}/typebox/build/index.mjs`,
  },
});
const { deeplink, renderIdeas, renderBoard } = await jiti.import("../src/dashboard-html.ts");

const runCtx = { scope: { kind: "run", runId: "R1" } };
const projectCtx = { scope: undefined };

const text = "see F12, V61 at A43, Q144 resolved by E277, fact T30, claim C5, resource R1, idea #17, member-3";
const out = deeplink(text, runCtx);

// Each id links to its page anchor under the run scope.
assert.match(out, /<a href="\/runs\/R1\/findings#F12">F12<\/a>/, "F# -> findings");
assert.match(out, /<a href="\/runs\/R1\/collaboration#V61">V61<\/a>/, "V# -> collaboration");
assert.match(out, /<a href="\/runs\/R1\/collaboration#A43">A43<\/a>/, "A# -> collaboration");
assert.match(out, /<a href="\/runs\/R1\/collaboration#Q144">Q144<\/a>/, "Q# -> collaboration");
assert.match(out, /<a href="\/runs\/R1\/facts#T30">T30<\/a>/, "T# -> facts");
assert.match(out, /<a href="\/runs\/R1\/claims#C5">C5<\/a>/, "C# -> claims");
assert.match(out, /<a href="\/runs\/R1\/resources#R1">R1<\/a>/, "R# -> resources");
assert.match(out, /<a href="\/runs\/R1\/ideas#idea-17">#17<\/a>/, "idea #n -> ideas");
assert.match(out, /<a href="\/runs\/R1\/members\/member-3[^"]*">member-3<\/a>/, "member-N -> member page");

// A reference in an entry owned by another run resolves to THAT run, not the page in view (#116).
const cross = deeplink("see F12, V3, idea #4, member-2", runCtx, "20261101-000000");
assert.match(cross, /<a href="\/runs\/20261101-000000\/findings#F12">F12<\/a>/, "F# links to the entry's own run");
assert.match(cross, /<a href="\/runs\/20261101-000000\/collaboration#V3">V3<\/a>/, "V# links to the entry's own run");
assert.match(cross, /<a href="\/runs\/20261101-000000\/ideas#idea-4">#4<\/a>/, "idea links to the entry's own run");
assert.match(cross, /<a href="\/runs\/20261101-000000\/members\/member-2[^"]*">member-2<\/a>/, "member links to the entry's own run");
assert.doesNotMatch(cross, /\/runs\/R1\//, "no reference falls back to the current scope when an own run is given");

// Evidence (E#) has no standalone anchor, so it stays plain text.
assert.match(out, /E277/, "E# is present");
assert.doesNotMatch(out, /#E277/, "E# is not linked (no anchor target)");

// Non-reference text is still escaped, and a lowercase hash is not mistaken for an id.
assert.match(deeplink("a < b & c", runCtx), /a &lt; b &amp; c/, "surrounding text is escaped");
assert.doesNotMatch(deeplink("revision a43f12 and c5e1", runCtx), /<a /, "lowercase hex is not linked");

// A member reference needs a run scope; in project scope it stays plain text.
assert.doesNotMatch(deeplink("member-3 did it", projectCtx), /<a /, "member not linked without a run scope");
// But a cross-page id still links from the project scope (to the project-level page).
assert.match(deeplink("see F12", projectCtx), /<a href="\/findings#F12">F12<\/a>/, "F# links at project scope");

// ---- the ideas and board pages deeplink their text too (#116 completion) ---------------------
const ideasVm = {
  owners: [],
  inProgress: [{ id: 1, mark: "~", text: "chase F12 against A43", owner: "member-2", note: "see T30" }],
  open: [], done: [], ruledOut: [],
};
const ideasHtml = renderIdeas(ideasVm, runCtx);
assert.match(ideasHtml, /<a href="\/runs\/R1\/findings#F12">F12<\/a>/, "idea text deeplinks F#");
assert.match(ideasHtml, /<a href="\/runs\/R1\/facts#T30">T30<\/a>/, "idea note deeplinks T#");

// A board post carries its own runId, so its references resolve to that run even when the board is
// viewed under a different (continued) run.
const boardVm = { run: undefined, order: "newest", entries: [{ runId: "20261101-000000", time: "00:01:00", author: "member-1", text: "closing #1; filed F12, see V61" }] };
const boardHtml = renderBoard(boardVm, runCtx);
assert.match(boardHtml, /<a href="\/runs\/20261101-000000\/findings#F12">F12<\/a>/, "a prior-run board post deeplinks F# to its own run");
assert.match(boardHtml, /<a href="\/runs\/20261101-000000\/collaboration#V61">V61<\/a>/, "and V# to its own run");
assert.match(boardHtml, /<a href="\/runs\/20261101-000000\/ideas#idea-1">#1<\/a>/, "and the idea to its own run");

console.log("PASS: horde-dashboard-deeplink-test");
