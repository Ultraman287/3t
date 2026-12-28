/**
 * T3 keeps the threads of a family it was asked for in the same list as all others, and removes them when nobody asks any
 * more. Older finished threads would therefore come and go in the list because somebody looked at agents. This takes the
 * list back to what the machines themselves sent.
 */
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

export interface Listed {
  /** T3's `liveNavigationThreadShellsAtom`. */
  threads: readonly EnvironmentThreadShell[];
  /** T3's `threadShellsAtom`: every thread it holds. */
  all: readonly EnvironmentThreadShell[];
  delegatedUnderParent: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  /** Whether a machine sent this thread with its list. */
  held(env: string, thread: string): boolean;
}

export function withoutFamilies(input: Listed): Pick<Listed, "threads" | "delegatedUnderParent"> {
  const { held } = input;
  const keyOf = (t: EnvironmentThreadShell): string => threadKey({ environmentId: t.environmentId, threadId: t.id });
  if (input.all.every((t) => held(t.environmentId, t.id))) return input;
  const under = new Set(input.delegatedUnderParent);
  const shown = new Set(input.threads.map(keyOf));
  const back: EnvironmentThreadShell[] = [];
  for (const t of input.all) {
    if (!held(t.environmentId, t.id)) continue;
    const orphan = t.delegatedFrom != null && under.has(keyOf(t)) && !held(t.delegatedFrom.environmentId, t.delegatedFrom.threadId);
    if (orphan) under.delete(keyOf(t));
    // A copy left behind by a move gives way to where the thread went on, once that is in the list.
    const copy = t.handoff?.state === "departed" && !held(t.handoff.environmentId, t.handoff.threadId);
    if ((orphan || copy) && !shown.has(keyOf(t)) && t.archivedAt === null && !input.hidden.has(keyOf(t)) && isListedThreadLineage(t.lineage) && !under.has(keyOf(t))) back.push(t);
  }
  return { threads: [...input.threads.filter((t) => held(t.environmentId, t.id)), ...back], delegatedUnderParent: under };
}
