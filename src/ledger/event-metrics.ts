import type { HordeEvent } from "./events.js";

export interface SolvedConfirmations {
  /** Members whose confirm-solved was the one credited for a proposal revision. */
  credited: string[];
  /** Members who confirmed the same proposal after the credited one; their text is in the event. */
  additional: string[];
  /** Members whose confirmation covered only the cited work they did not write. */
  partial: string[];
  /** Members whose confirm-solved was bound to a now-superseded answer revision. */
  stale: string[];
}

/** The report names every member that confirmed the proposal, not only the one credited. */
/**
 * `currentRevision` is the answer revision the run settled on. A confirm-solved bound to a
 * different (superseded) revision is reported as stale rather than credited, so the confirmation
 * count cannot disagree with the `solved:` line when a later proposal dropped the validation (#118).
 */
export function solvedConfirmations(events: HordeEvent[], currentRevision?: string): SolvedConfirmations {
  const out: SolvedConfirmations = { credited: [], additional: [], partial: [], stale: [] };
  for (const event of events) {
    if (event.action !== "confirm-solved" || event.outcome === "rejected" || event.outcome === "intent") continue;
    const input = event.payload.input as { revision?: unknown } | undefined;
    if (currentRevision !== undefined && typeof input?.revision === "string" && input.revision !== currentRevision) {
      out.stale.push(event.actor);
      continue;
    }
    const result = event.payload.result as { confirmation?: unknown } | undefined;
    if (event.outcome === "applied" && result?.confirmation === "partial") out.partial.push(event.actor);
    else if (event.outcome === "applied" && result?.confirmation !== "additional") out.credited.push(event.actor);
    else out.additional.push(event.actor);
  }
  return out;
}

export function ideaCreationCount(events: HordeEvent[]): number {
  return events.filter((event) => event.action === "idea" && event.outcome === "applied").length;
}

/** Idea creations the dedup folded into an existing idea, by that idea's id, most absorbed first. */
export function absorbedIdeaCreations(events: HordeEvent[]): Array<{ id: number; count: number }> {
  const counts = new Map<number, number>();
  for (const event of events) {
    if (event.action !== "idea" || event.outcome !== "noop") continue;
    const id = (event.payload.result as { id?: unknown } | undefined)?.id;
    if (typeof id === "number") counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count || a.id - b.id);
}
