import { oneLine } from "../format.js";
import { ruleOutUnchecked, type Idea } from "../ledger/ideas.js";

const DUPLICATE_OF =
  /\b(?:dup(?:e|licate)?s? of|duplicates|same as|covered by|folded into|merged into|subsumed by)\s+(?:idea\s+)?#(\d+)/i;

/** The idea a close note names as the one that carries this idea's scope ("dup of #2"). */
export function duplicateTarget(note: string | undefined): number | undefined {
  const match = DUPLICATE_OF.exec(note ?? "");
  return match ? Number(match[1]) : undefined;
}

/**
 * A close as "dup of #N" hands this idea's scope to #N, so #N has to be an idea that can carry
 * it. A missing idea, or the idea itself, carries nothing, and the close is refused.
 */
export function requireDuplicateTarget(ideas: Idea[], id: number, note: string | undefined): Idea | undefined {
  const target = duplicateTarget(note);
  if (target === undefined) return undefined;
  if (target === id) throw new Error(`horde: #${id} cannot be closed as a duplicate of itself; name the idea that carries its scope`);
  const survivor = ideas.find((idea) => idea.id === target);
  if (!survivor) {
    throw new Error(`horde: #${id} is closed as a duplicate of #${target}, which does not exist; name the idea that carries its scope`);
  }
  return survivor;
}

/**
 * What the member closing #id as a duplicate is told about the idea it points at. A duplicate
 * close reads as coverage, so when the surviving idea is already closed, or nobody holds it, the
 * receipt says whose result the scope now rests on (#160).
 */
export function duplicateCloseNote(closed: Idea, survivor: Idea | undefined): string {
  if (!survivor) return "";
  const head = `\nNote: #${closed.id} is closed as a duplicate of #${survivor.id} ("${oneLine(survivor.text, 80)}")`;
  if (survivor.mark === "~") {
    return `${head}, which ${survivor.owner} holds. ${survivor.owner} is told at its close that it covers #${closed.id} too.`;
  }
  if (survivor.mark === " ") {
    return `${head}, which nobody holds. Its scope is covered only once someone claims and finishes #${survivor.id}.`;
  }
  const gaps = ruleOutUnchecked(survivor);
  const result = survivor.note ? `: ${oneLine(survivor.note, 160)}` : "";
  return (
    `${head}, which is already closed${result}. ` +
    (gaps ? `It declared unchecked scope (${gaps}). ` : "") +
    `Anything #${closed.id} names that #${survivor.id}'s result does not cover is now covered by no idea; add it as a new idea.`
  );
}

/**
 * What the member closing #id is told when other ideas were closed as duplicates of it, by a
 * member or by a refused claim (`claimIdea` rules the losing idea out as "dup of #N"): this close
 * stands for their scope too. A surviving idea was finished with part of a duplicate's scope
 * unexecuted, and the duplicate's rule-out read as coverage of it (#160).
 */
export function inheritedScopeNote(ideas: Idea[], closed: Idea): string {
  // Only a closed idea carries a note, so a note naming this idea is always a finished close.
  const duplicates = ideas.filter((idea) => idea.id !== closed.id && duplicateTarget(idea.note) === closed.id);
  if (!duplicates.length) return "";
  const list = duplicates.map((idea) => `#${idea.id} ("${oneLine(idea.text, 80)}")`).join(", ");
  return (
    `\nNote: ${list} ${duplicates.length === 1 ? "was" : "were"} closed as a duplicate of #${closed.id}, so this close covers ` +
    `${duplicates.length === 1 ? "its" : "their"} scope too. If part of that scope was not executed, add an idea for it so it is not read as covered.`
  );
}
