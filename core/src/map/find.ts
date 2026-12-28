/** Search over all machines: T3's own ranking of titles, projects and branches, then of what its servers found in messages. */
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { searchThreadList } from "@t3tools/client-runtime/state/thread-list";
import { type EnvironmentThreadSearchMatch, filterSearchableThreads, threadSearchMatchKey, threadSearchSubject } from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { type Found, LIMITS } from "../protocol.ts";
import { oneLine } from "../text.ts";

/** Titles that lead, so that the words found in messages are never pushed out by them. */
const TITLES = 30;

export interface FindInput {
  query: string;
  threads: readonly EnvironmentThreadShell[];
  matches: readonly EnvironmentThreadSearchMatch[];
  projectName(env: string, project: string): string | undefined;
}

export function findThreads({ query, threads, matches, projectName }: FindInput, now: number): Found[] {
  const known = new Map(filterSearchableThreads(threads).map((t) => [threadSearchMatchKey({ environmentId: t.environmentId, threadId: t.id }), t]));
  const project = (t: EnvironmentThreadShell): string | null => projectName(t.environmentId, t.projectId) ?? null;
  const ranked = rankMessageMatches(matches, (m) => {
    const thread = known.get(threadSearchMatchKey(m));
    return thread && threadSearchSubject(thread, project(thread));
  }, foldSearchQuery(query), now);
  // The best message of each thread.
  const words = new Map<string, EnvironmentThreadSearchMatch>();
  for (const m of ranked) if (!words.has(threadSearchMatchKey(m))) words.set(threadSearchMatchKey(m), m);
  const { results } = searchThreadList([...known.values()], query, new Map([...words.keys()].map((k) => [k, {}])), now, { projectTitleOf: project, titleLimit: TITLES });
  return results.slice(0, LIMITS.found).map((t) => {
    const match = words.get(threadSearchMatchKey({ environmentId: t.environmentId, threadId: t.id }));
    const name = project(t);
    const at = Date.parse(t.updatedAt);
    return {
      env: t.environmentId, thread: t.id, title: oneLine(t.title, LIMITS.short), from: match?.source ?? "title",
      ...(name === null ? {} : { project_name: oneLine(name, LIMITS.short) }),
      ...(match === undefined ? {} : { snippet: oneLine(match.snippet, LIMITS.short) }),
      ...(Number.isFinite(at) ? { at_ms: at } : {}),
    };
  });
}
