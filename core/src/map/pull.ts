/** Pull requests as T3 links them to threads, and what a host says about one: its checks and what reviewers wrote. */
import type { PullRequestActivity, PullRequestChecks } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { LIMITS, type Note, type Pull, type PullCheck } from "../protocol.ts";
import { clean, keepStart } from "../text.ts";
import { defined, short } from "./item.ts";

const CHANGED = (l: ThreadPullRequestLink): string => l.snapshot?.updatedAt ?? l.linkedAt;

/** Open ones first, then the latest. */
export function pullsOf(links: readonly ThreadPullRequestLink[] | undefined): readonly ThreadPullRequestLink[] {
  const closed = (l: ThreadPullRequestLink): number => (l.snapshot === null || l.snapshot.state === "open" ? 0 : 1);
  return [...visibleThreadPullRequests(links ?? [])].sort((a, b) => closed(a) - closed(b) || CHANGED(b).localeCompare(CHANGED(a)));
}

const REVIEWS = { approved: "approved", "changes-requested": "changes", "review-required": "wanted" } as const;

export const mapPull = ({ repository, number, snapshot }: ThreadPullRequestLink): Pull =>
  defined<Pull>({
    repo: short(repository), number, title: snapshot ? short(snapshot.title) || undefined : undefined, state: snapshot?.state, draft: snapshot?.isDraft || undefined,
    checks: snapshot?.checksState, review: snapshot?.reviewDecision ? REVIEWS[snapshot.reviewDecision] : undefined,
  });

const CHECKS: Record<PullRequestChecks["checks"][number]["status"], PullCheck["state"] | null> = {
  failure: "failed", "action-required": "failed", cancelled: "failed", pending: "waiting", success: null, skipped: null, neutral: null,
};

/** What is wrong, then what is still running. The rest is only counted. */
export function mapChecks({ checks }: PullRequestChecks): { checks: PullCheck[]; passed: number } {
  const told = checks.flatMap((c): PullCheck[] => {
    const state = CHECKS[c.status];
    return state === null ? [] : [defined<PullCheck>({ name: short(c.name), state, text: c.description ? short(c.description) || undefined : undefined })];
  });
  return { checks: told.sort((a, b) => Number(a.state === "waiting") - Number(b.state === "waiting")).slice(0, LIMITS.pullChecks), passed: checks.filter((c) => c.status === "success").length };
}

/** What people and reviewing programs still want: open review threads, then remarks, the latest first. */
export function mapNotes(a: PullRequestActivity): { notes: Note[]; more: number } {
  const text = (s: string): string => keepStart(clean(s.replace(/<!--[\s\S]*?-->|[\x01-\x08\x0b-\x1f\x7f]/g, "")).trim(), LIMITS.note);
  const threads = a.reviewThreads.filter((t) => !t.isResolved && t.comments.length > 0).map((t) => {
    const [first, ...rest] = t.comments;
    const last = rest.at(-1);
    return defined<Note>({
      who: short(first!.author?.login ?? "Someone"), at_ms: Date.parse(first!.createdAt) || 0, path: short(t.path), line: t.line ?? undefined, old: t.isOutdated || undefined,
      text: text(last === undefined ? first!.body : `${first!.body}\n\n${last.author?.login ?? "Someone"}: ${last.body}`),
    });
  });
  const remarks = a.comments.filter((c) => c.kind !== "review-comment").map((c) =>
    defined<Note>({
      who: short(c.author?.login ?? "Someone"), at_ms: Date.parse(c.createdAt) || 0, verdict: c.reviewState ? short(c.reviewState.toLowerCase().replaceAll("_", " ")) : undefined, text: text(c.body),
    }));
  const newest = (x: Note, y: Note): number => y.at_ms - x.at_ms;
  const all = [...threads.sort(newest), ...remarks.sort(newest)].filter((n) => n.text !== "" || n.verdict !== undefined);
  return { notes: all.slice(0, LIMITS.pullNotes), more: Math.max(0, all.length - LIMITS.pullNotes) + (a.commentsTruncated || a.reviewThreadsTruncated ? 1 : 0) };
}
