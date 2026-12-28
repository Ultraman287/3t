/** Pull requests: which come first, what a check means, and what reviewers still want. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequestActivity, PullRequestChecks } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { mapChecks, mapNotes, mapPull, pullsOf } from "../../src/map/pull.ts";

const AT = "2026-12-27T10:00:00.000Z";
const link = (number: number, more: object | null, source = "agent") =>
  ({ host: "github.com", repository: "acme/shop", number, url: "", source, linkedAt: AT, snapshot: more && { state: "open", title: `PR ${number}`, isDraft: false, updatedAt: AT, ...more } }) as unknown as ThreadPullRequestLink;

test("open pull requests come first, hidden ones not at all", () => {
  const got = pullsOf([link(1, { state: "merged", updatedAt: "2026-12-28T10:00:00.000Z" }), link(2, { checksState: "failing", reviewDecision: "changes-requested" }), link(3, null), link(4, {}, "stack-dismissed")]);
  assert.deepEqual(got.map((l) => l.number), [2, 3, 1]);
  assert.deepEqual(got.slice(0, 2).map(mapPull), [{ repo: "acme/shop", number: 2, title: "PR 2", state: "open", checks: "failing", review: "changes" }, { repo: "acme/shop", number: 3 }]);
});

test("failed checks before waiting ones, passed ones counted; open review threads before remarks", () => {
  const check = (name: string, status: string) => ({ name, status, description: null, url: null });
  const checks = mapChecks({ state: "open", checks: [check("a", "success"), check("b", "pending"), check("c", "failure"), check("d", "skipped")] } as unknown as PullRequestChecks);
  assert.deepEqual(checks, { checks: [{ name: "c", state: "failed" }, { name: "b", state: "waiting" }], passed: 1 });
  const said = (login: string, body: string) => ({ author: { login }, body, createdAt: AT });
  const thread = (isResolved: boolean) => ({ path: "src/a.ts", line: 12, isResolved, isOutdated: false, comments: [said("kim", "Why?"), said("bo", "Because.")] });
  const { notes, more } = mapNotes({ comments: [{ ...said("kim", "<!-- bot -->"), kind: "review", reviewState: "CHANGES_REQUESTED" }, { ...said("ci", " <!-- x --> "), kind: "issue-comment", reviewState: null }], reviewThreads: [thread(false), thread(true)], commentsTruncated: false } as unknown as PullRequestActivity);
  const at_ms = Date.parse(AT);
  assert.deepEqual(notes, [{ who: "kim", at_ms, path: "src/a.ts", line: 12, text: "Why?\n\nbo: Because." }, { who: "kim", at_ms, verdict: "changes requested", text: "" }]);
  assert.equal(more, 0);
});
