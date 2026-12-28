/** Rows: which, where, in what state. T3's side is what its sidebar computes with the settings it ships with. */
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import { hasUnseenCompletion, resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "../core/src/protocol.ts";
import { A, ago, B, finished, NOW, request, running, type Shell, subagentOf, thread, world } from "./harness.ts";

type World = ReturnType<typeof world>;
/** T3's list, one line for each row. `shelf` is the web client's Working shelf. */
function t3(w: World, shelf: boolean): string[] {
  const p = partitionThreadList({ threads: w.listed(), now: new Date(NOW).toISOString(), delegatedUnderParent: w.under(), workingShelfEnabled: shelf });
  return ([["pinned", p.pinnedThreads], ["active", p.activeThreads], ["working", p.workingThreads], ["snoozed", p.snoozedThreads], ["settled", p.settledThreads]] as const).flatMap(([section, threads]) =>
    threads.map((t) => [section, t.environmentId, t.id, resolveThreadListRowStatus(t), hasUnseenCompletion(t), t.group?.id ?? ""].join(" ")));
}
function core(w: World): string[] {
  const sections = ["pinned", "active", "working", "snoozed", "settled"];
  return [...w.rows()].flatMap(([env, rows]) => rows.map((r) => ({ env, r })))
    .sort((x, y) => sections.indexOf(x.r.section) - sections.indexOf(y.r.section) || (x.r.order! < y.r.order! ? -1 : 1))
    .map(({ env, r }) => [r.section, env, r.id, r.status, r.unread === true, r.group ?? ""].join(" "));
}
const row = (w: World, id: string) => [...w.rows().values()].flat().find((r) => r.id === id);
/** How the interface decides that a row needs a person (app/src/model/query.blood, `attention`). */
const calls = (r: ReturnType<typeof row>) => !["snoozed", "settled"].includes(r?.section ?? "") && ((r?.needs_you ?? 0) > 0 || ["approval", "input", "action", "request"].includes(r?.status ?? ""));

test("3000 random threads on two machines: the same rows, sections, order, states and groups", () => {
  // Fixed, so that a failure comes back. The high bits choose; the low ones of such a generator repeat.
  let seed = 7;
  const pick = <T>(all: readonly T[]): T => all[Math.floor(((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32) * all.length)]!;
  for (let round = 0; round < 60; round++) {
    const make = (env: string): Shell[] => Array.from({ length: 25 }, (_, i) => {
      const minutes = () => ago(pick([1, 2, 3, 4, 6, 8, 50, 700, 9_000]));
      return thread(`t${i}`, {
        ...pick([{}, running, finished, { ...finished, status: "failed", lastErrorClass: pick([null, "usage_limit"]) }, { ...finished, status: "interrupted" }, { ...running, activityRunStatus: "waiting", status: "waiting" }, { ...running, activeRunId: null, activityRunStatus: undefined, status: "queued" }]),
        pendingRuntimeRequest: pick([null, null, null, request("command"), request("user_input"), request("auth_refresh")]),
        settledOverride: pick([null, null, "settled", "active"]), settledAt: minutes(), pinnedAt: pick([null, null, null, minutes()]), snoozedUntil: pick([null, null, null, ago(-60), ago(2)]), snoozedAt: minutes(),
        group: pick([null, null, { id: "g1", name: "Launch" }, { id: `g-${env}`, name: "Launch" }]), blockedOnThreadWait: pick([false, false, true]), latestUserMessageAt: minutes(), lastVisitedAt: pick([undefined, null, minutes()]),
        tags: pick([[], [], ["quiet"]]), archivedAt: pick([null, null, null, null, minutes()]), createdAt: minutes(), pendingGuestMessageCount: pick([0, 0, 0, 2]),
        ...(i > 0 && pick([true, false, false, false]) ? subagentOf(`t${pick([0, 1, 2, 3])}`) : {}),
      });
    });
    const w = world({ a: make("a"), b: make("b"), hiddenTags: pick([undefined, ["quiet"]]), groupsOffAt: pick([undefined, B]), phaseOfB: pick(["connected", "reconnecting", "offline"]) });
    assert.deepEqual(core(w), t3(w, true), `round ${round}`);
    for (const r of [...w.rows().values()].flat()) assert.ok(check("core", { t: "thread", env: "e", item: { ...r, rev: 1 } }, "strict").ok);
  }
});

test("groups with one name on two machines stay two; with the setting off a machine has none", () => {
  const same = (id: string) => ({ group: { id, name: "Launch" } });
  const a = [thread("1", same("g1"))];
  assert.deepEqual([...world({ a, b: [thread("1", same("g2"))] }).rows().values()].flat().map((r) => [r.group, r.group_name]), [["g1", "Launch"], ["g2", "Launch"]]);
  assert.deepEqual([...world({ a, b: [thread("1", same("g2"))], groupsOffAt: B }).rows().values()].flat().map((r) => r.group), ["g1", undefined]);
});

test("a settled thread that gets a message is active again", () => {
  const settled = { settledOverride: "settled", settledAt: ago(60) };
  const w = world({ a: [thread("1", { ...finished, ...settled })] });
  assert.equal(row(w, "1")!.section, "settled");
  w.set(A, [thread("1", { ...running, settledOverride: "active", settledAt: null, unsettledAt: ago(1) })]);
  assert.deepEqual([row(w, "1")!.section, row(w, "1")!.status, row(w, "1")!.settled], ["working", "working", undefined]);
});

test("with T3's shipped settings a working thread stands in the Working shelf", () => {
  const w = world({ a: [thread("busy", running), thread("idle", finished)] });
  assert.deepEqual(core(w), t3(w, true));
});

test("a settled thread with an old plan that was never picked up asks for nobody", () => {
  // The server says `hasActionableProposedPlan` for any plan that was never replaced. T3's web client shows it only in plan mode after a run.
  const w = world({ a: [thread("1", { ...finished, interactionMode: "default", hasActionableProposedPlan: true, settledOverride: "settled", settledAt: ago(60) })] });
  assert.equal(resolveThreadListRowStatus(w.listed()[0]!), "ready");
  assert.equal(row(w, "1")!.needs_you, undefined);
});

test("a plan being built, outside plan mode, asks for nobody", () => {
  const w = world({ a: [thread("1", { ...running, interactionMode: "default", hasActionableProposedPlan: true })] });
  assert.equal(calls(row(w, "1")), false);
});

test("a plan that is ready in plan mode calls the person", () => {
  assert.equal(calls(row(world({ a: [thread("1", { ...finished, interactionMode: "plan", hasActionableProposedPlan: true })] }), "1")), true);
});

test("a login that the server renews by itself asks for nobody", () => {
  const w = world({ a: [thread("1", { ...running, pendingRuntimeRequest: request("auth_refresh") })] });
  assert.equal(resolveThreadListRowStatus(w.listed()[0]!), "working");
  assert.equal(calls(row(w, "1")), false);
});

test("a question put off with Snooze stays put off", () => {
  const w = world({ a: [thread("1", { ...running, pendingRuntimeRequest: request("user_input"), snoozedAt: ago(1), snoozedUntil: ago(-60) })] });
  assert.equal(row(w, "1")!.section, "snoozed", "T3 keeps it in Snoozed");
  assert.equal(calls(row(w, "1")), false);
});

test("a subagent's approval reaches its parent's row", () => {
  const w = world({ a: [thread("p", running), thread("c", { ...running, ...subagentOf("p"), pendingRuntimeRequest: request("command") })] });
  assert.deepEqual([...w.rows().values()].flat().map((r) => [r.id, r.status, r.needs_you]), [["p", "approval", 1]]);
});

test("a thread that woke from Snooze says so", () => {
  const w = world({ a: [thread("1", { ...finished, snoozedAt: ago(90), snoozedUntil: ago(2), lastVisitedAt: ago(80), latestRunCompletedAt: ago(85) })] });
  assert.equal(row(w, "1")!.woke, true);
});
