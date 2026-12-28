/** Families: who is under whom, in what order and state, where a thread comes from, and who a row waits for. T3's side is its agents panel. */
import { deriveThreadSubagentsOverview, type ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { resolveListedAncestorThreadRef, subagentRequest } from "@t3tools/client-runtime/state/threads";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mapOrigin, mapTree, type TreeInput } from "../core/src/map/tree.ts";
import { check, type Node } from "../core/src/protocol.ts";
import { A, ago, B, finished, request, running, type Shell, subagentOf, thread, world } from "./harness.ts";

type World = ReturnType<typeof world>;
type Projection = NonNullable<TreeInput["projection"]>;

let seed = 5;
const pick = <T>(all: readonly T[]): T => all[Math.floor(((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32) * all.length)]!;
const minutes = () => ago(pick([1, 2, 3, 4, 6, 8, 50, 700, 9_000]));

const WORK = [running, running, finished, finished, { ...finished, status: "failed" }, { ...finished, status: "interrupted" }, { ...running, activityRunStatus: "waiting", status: "waiting" }, { ...running, activeRunId: null, activityRunStatus: undefined, status: "queued" }, { latestRunId: null, activeRunId: null, status: "idle" }];
export const task = (id: string, more: object = {}) => ({
  id, threadId: "root", runId: "run-1", parentNodeId: "node-root", origin: "app_owned", createdBy: "agent", driver: "codex", providerInstanceId: "codex", providerThreadId: null, childThreadId: null,
  nativeTaskRef: null, prompt: `Do ${id}`, title: null, model: null, status: "running", result: null, startedAt: ago(9), completedAt: null, updatedAt: ago(4), ...more,
});
const projectionOf = (subagents: object[], undone: string[] = []): Projection => ({
  subagents, runs: ["run-1", "run-2"].map((id, i) => ({ id, ordinal: i + 1, status: undone.includes(id) ? "rolled_back" : "running", startedAt: ago(10), requestedAt: ago(10), completedAt: null })),
}) as never;

function tree(w: World, id: string, projection: Projection | null = null, more: Partial<TreeInput> = {}) {
  const made = mapTree({ env: A, thread: id, projection, reopened: new Set(), complete: true, family: w.family(), ...more });
  sound(made.nodes);
  return made;
}
/** The protocol's rules for a whole tree. */
function sound(nodes: readonly Node[]): void {
  const ids = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(ids.size, nodes.length, "an id twice");
  assert.ok(nodes.length <= 200);
  const before = new Set<string>();
  for (const n of nodes) {
    const checked = check("core", { t: "node", env: "e", thread: "t", item: n }, "strict");
    assert.ok(checked.ok, "error" in checked ? checked.error : "");
    assert.ok(n.under === undefined || before.has(n.under), "a parent stands before what is under it");
    before.add(n.id);
  }
}
const under = (nodes: readonly Node[], id?: string) => nodes.filter((n) => n.under === id).sort((a, b) => (a.order < b.order ? -1 : 1));
/** The rows as the interface shows them: depth first, by `order`. */
function shown(nodes: readonly Node[], want: (n: Node) => boolean, id?: string, depth = 0): string[] {
  return under(nodes, id).filter(want).flatMap((n) => [`${depth} ${n.id} ${n.state}`, ...shown(nodes, want, n.id, depth + 1)]);
}
const WORD: Record<string, string> = { completed: "done" };
/** T3's agents panel with every workflow and phase unfolded (apps/web/src/components/chat/ThreadSubagentsPanel.tsx). */
function panel(w: World, id: string, projection: Projection | null, complete: boolean): string[] {
  const all = w.registry.get(w.atoms.threadShellsAtom);
  const hidden = w.registry.get(w.atoms.hiddenThreadKeysAtom);
  const o = deriveThreadSubagentsOverview({
    currentThreadId: ThreadId.make(id), projection, shells: w.registry.get(w.atoms.descendantSubagentsAtom({ environmentId: A, threadId: ThreadId.make(id) })),
    childShellsComplete: complete, isThreadHidden: (t) => hidden.has(threadKey({ environmentId: A, threadId: t })),
  });
  const line = (r: ThreadSubagentOverviewRow, more: number): string[] => {
    const thread = r.subagent?.remoteChild ?? (r.childThreadId && { environmentId: A, threadId: r.childThreadId });
    const shell = thread ? all.find((t) => t.id === thread.threadId && t.environmentId === thread.environmentId)?.source : undefined;
    const asks = shell !== undefined && subagentRequest(shell) !== null;
    const state = asks || (r.status === "idle" && r.rawSubagent?.parked) ? "waiting" : (WORD[r.status] ?? r.status);
    const steps = r.workflowGroup ? [...r.workflowGroup.phases.flatMap((p) => p.members), ...r.workflowGroup.unphasedMembers] : [];
    return [`${r.depth + more} ${r.key} ${state}`, ...steps.flatMap((m) => [
      `${r.depth + more + 1} step:${m.id} ${WORD[m.status] ?? m.status}`,
      ...(m.childThreadId ? (o.workflowMemberDescendants.get(ThreadId.make(m.childThreadId)) ?? []).flatMap((d) => line(d, r.depth + more + 1)) : []),
    ])];
  };
  return o.rows.flatMap((r) => line(r, 0));
}

/** A machine with a root, agents at random depths, side chats, forks, groups, and a root that T3 leaves out. */
function family() {
  const a: Shell[] = [thread("root", { ...pick(WORK), group: pick([null, { id: "g1", name: "Launch" }]) })];
  const b: Shell[] = [];
  const kids: string[] = ["root"];
  const n = pick([3, 8, 14, 25]);
  for (let i = 0; i < n; i++) {
    const id = `t${i}`;
    const parent = pick(kids);
    const kind = pick(["agent", "agent", "agent", "chat", "fork", "remote", "alone"]);
    const state = {
      ...pick(WORK), updatedAt: minutes(), createdAt: minutes(), pendingRuntimeRequest: pick([null, null, null, request("command"), { ...request("user_input"), createdAt: minutes() }]),
      creationSource: pick(["web", "provider"]), archivedAt: pick([null, null, null, null, null, ago(5)]), tags: pick([[], [], [], ["quiet"]]), group: pick([null, null, { id: "g1", name: "Launch" }, { id: "g2", name: "Search" }]),
    };
    const lineage = { rootThreadId: ThreadId.make("root"), parentThreadId: ThreadId.make(parent) };
    if (kind === "agent") a.push(thread(id, { ...state, ...subagentOf(parent), lineage: { ...lineage, relationshipToParent: "subagent" } }));
    else if (kind === "chat") a.push(thread(id, { ...state, creationSource: "web", lineage: { ...lineage, relationshipToParent: "fork", sideChat: true } }));
    else if (kind === "fork") a.push(thread(id, { ...state, creationSource: "web", lineage: { ...lineage, relationshipToParent: "fork" } }));
    else if (kind === "remote") b.push(thread(id, { ...state, creationSource: "mcp", delegatedFrom: { environmentId: A, threadId: ThreadId.make(parent), title: "Root" } }));
    else a.push(thread(id, state));
    if (kind === "agent" || kind === "chat") kids.push(id);
  }
  const mine = [...a].filter((t) => t.lineage.parentThreadId === "root" && t.lineage.relationshipToParent === "subagent" && pick([true, true, false]));
  const status = () => pick(["pending", "running", "waiting", "completed", "failed", "cancelled", "interrupted", "idle"]);
  const over = (s: string) => ["pending", "running", "waiting"].includes(s) ? { status: s } : { status: s, completedAt: minutes(), ...(s === "idle" && pick([true, false]) ? { parked: true } : {}) };
  const records: object[] = mine.map((t, i) => task(`s${i}`, { childThreadId: t.id, origin: t.creationSource === "provider" ? "provider_native" : "app_owned", runId: pick(["run-1", "run-2"]), updatedAt: minutes(), startedAt: minutes(), ...over(status()) }));
  for (const t of b) if (t.delegatedFrom!.threadId === "root") records.push(task(`r-${t.id}`, { remoteChild: { environmentId: B, threadId: t.id, label: "Server" }, updatedAt: minutes(), ...over(status()) }));
  for (let i = 0; i < pick([0, 2, 4]); i++) records.push(task(`n${i}`, { origin: "provider_native", parentNodeId: pick(["node-root", "n0", "n1", "s0"]), updatedAt: minutes(), ...over(status()) }));
  if (pick([true, false])) {
    const member = a.find((t) => t.creationSource === "provider" && t.lineage.parentThreadId === "root" && t.lineage.relationshipToParent === "subagent" && !mine.includes(t));
    records.push(task("flow", { origin: "provider_native", ...over(status()), updatedAt: minutes(), workflow: {
      name: "review", phases: [{ index: 0, title: "Read" }, { index: 1, title: "Write" }], agents: Array.from({ length: pick([1, 5]) }, (_, i) => ({
        index: i, label: `Step ${i}`, state: pick(["queued", "running", "completed", "failed"]), startedAt: ago(8).epochMilliseconds, ...pick([{}, { phaseIndex: 0, phaseTitle: "Read" }, { phaseIndex: 1 }]), ...(i === 0 && member ? { childThreadId: member.id } : {}),
      })) } }));
  }
  return { a, b, projection: pick([null, projectionOf(records, pick([[], [], ["run-2"]]))]) };
}

test("1500 random families: the same agents, under the same ones, in T3's order and state", () => {
  let deep = 0, steps = 0, asks = 0;
  for (let round = 0; round < 1500; round++) {
    const { a, b, projection } = family();
    const w = world({ a, b, hiddenTags: pick([undefined, ["quiet"]]) });
    const complete = pick([true, false]);
    const { nodes } = tree(w, "root", projection, { complete });
    // T3 shows side chats elsewhere, and does not show what an agent, and not the thread itself, started on another machine.
    const t3 = panel(w, "root", projection, complete);
    const keys = new Set(t3.map((l) => l.split(" ")[1]!));
    const core = shown(nodes, (n) => n.kind !== "side_chat" && n.kind !== "fork" && !(n.id.startsWith("remote:") && !keys.has(n.id)));
    assert.deepEqual(core, t3, `round ${round}`);
    deep += t3.filter((l) => l.startsWith("3 ")).length;
    steps += t3.filter((l) => l.includes("step:")).length;
    asks += nodes.filter((n) => n.waits === "approval").length;
  }
  assert.ok(deep > 100 && steps > 100 && asks > 100, `the families are too plain: ${[deep, steps, asks]}`);
});

test("1500 random families: whoever makes T3 mark the thread is in its tree", () => {
  let seen = 0;
  for (let round = 0; round < 1500; round++) {
    const { a, b } = family();
    const w = world({ a, b });
    const { nodes } = tree(w, "root");
    for (const child of w.registry.get(w.atoms.childThreadInputsAtom({ environmentId: A, threadId: ThreadId.make("root") }))) {
      if (child.archivedAt !== null) continue;
      // Under an archived one nothing is shown, as in T3.
      let up: typeof child | undefined = child;
      while (up && up.archivedAt === null && up.id !== "root") up = w.family().shell(up.delegatedFrom?.environmentId ?? up.environmentId, up.delegatedFrom?.threadId ?? up.lineage.parentThreadId!);
      if (up?.id !== "root") continue;
      const node = nodes.find((n) => n.env === child.environmentId && n.thread === child.id);
      assert.ok(node, `round ${round}: ${child.id} is missing`);
      assert.ok(node.state === "waiting" && ["approval", "input", "action", "request"].includes(node.waits!), `round ${round}: ${node.state} ${node.waits}`);
      seen++;
    }
  }
  assert.ok(seen > 500, String(seen));
});

test("1500 random families: the path up ends at the row T3 shows for the thread", () => {
  for (let round = 0; round < 1500; round++) {
    const { a, b } = family();
    const w = world({ a, b });
    const all = w.registry.get(w.atoms.threadShellsAtom);
    for (const t of all) {
      const origin = mapOrigin(t.environmentId, t.source, w.family());
      const checked = check("core", { t: "lineage", env: t.environmentId, thread: t.id, live: 0, ...origin }, "strict");
      assert.ok(checked.ok, "error" in checked ? checked.error : "");
      const t3 = resolveListedAncestorThreadRef({ environmentId: t.environmentId, threadId: t.id }, all);
      const top = origin.up?.[0] ?? { env: t.environmentId, thread: t.id };
      // An archived thread is no row, so T3 stops below it. The path still names it.
      const chain = [...(origin.up ?? []), { env: t.environmentId, thread: t.id }];
      if (chain.some((c) => w.family().shell(c.env, c.thread)?.archivedAt !== null)) continue;
      assert.deepEqual([top.env, top.thread], [t3.environmentId, t3.threadId], `round ${round} ${t.id}`);
    }
  }
});

test("1500 random families: a row calls the person only if T3 marks it, and names a thread that asks", () => {
  let named = 0;
  for (let round = 0; round < 1500; round++) {
    const { a, b } = family();
    const w = world({ a, b });
    for (const [env, rows] of w.rows()) for (const r of rows) {
      const t = w.listed().find((x) => x.environmentId === env && x.id === r.id)!;
      const own = resolveThreadListRowStatus({ ...t, pendingSubagentRequest: null });
      const marked = ["approval", "input", "action", "request"].includes(resolveThreadListRowStatus(t));
      assert.equal((r.needs_you ?? 0) > 0, marked, `round ${round} ${r.id}: ${r.needs_you} ${r.status}`);
      assert.equal(r.waiter_thread !== undefined, own !== r.status && marked, `round ${round} ${r.id}: ${r.status} ${own} ${r.waiter_thread}`);
      if (r.waiter_thread === undefined) continue;
      named++;
      const waiter = w.registry.get(w.atoms.childThreadInputsAtom({ environmentId: t.environmentId, threadId: t.id })).find((c) => c.id === r.waiter_thread && c.environmentId === r.waiter_env);
      assert.ok(waiter, "the one named is under it");
      // T3 lets those ask on their parent, so the one named can always be answered.
      assert.equal(mapOrigin(waiter.environmentId, waiter.source, w.family()).talks, true);
      assert.equal(r.waiter_status, r.status);
    }
  }
  assert.ok(named > 100, String(named));
});

test("1500 random families looked at: the list stays as it is", () => {
  let changed = 0;
  for (let round = 0; round < 1500; round++) {
    const { a, b } = family();
    // One case is left out, because there T3's own mark changes: a remote task that asks, under an old side chat that is not sent.
    // T3 sends no agent that rests and no old thread, unless something under it is sent, and gives them when a family is asked for.
    const kept = new Set<string>();
    for (const t of [...b, ...a].toReversed()) {
      const works = ["running", "waiting", "queued"].includes(t.status) || t.pendingRuntimeRequest !== null;
      const agent = t.lineage.relationshipToParent === "subagent";
      if (!works && !kept.has(t.id) && !((agent || t.lineage.sideChat) && b.some((x) => x.delegatedFrom!.threadId === t.id)) && pick([true, false])) continue;
      kept.add(t.id);
      if (t.lineage.parentThreadId !== null && (agent || t.lineage.sideChat)) kept.add(t.lineage.parentThreadId);
    }
    const rests = (t: Shell) => !kept.has(t.id);
    const left = { a: a.filter(rests), b: b.filter(rests) };
    const moved = thread("copy", { ...finished, handoff: { state: "departed", handoffId: "h", environmentId: B, threadId: ThreadId.make("gone-on"), label: "Server" } });
    const more = pick([[], [moved]]);
    const before = world({ a: [...a.filter((t) => !left.a.includes(t)), ...more], b: b.filter((t) => !left.b.includes(t)) });
    const during = world({ a: [...a.filter((t) => !left.a.includes(t)), ...more], b: b.filter((t) => !left.b.includes(t)), extra: { a: left.a, b: [...left.b, ...(more.length ? [thread("gone-on", finished)] : [])] } });
    assert.deepEqual(during.rows(), before.rows(), `round ${round}`);
    if (during.listed().length !== before.listed().length) changed++;
  }
  assert.ok(changed > 500, `T3's own list did change: ${changed}`);
});

test("a question that a working coordinator can answer calls nobody, an approval does", () => {
  const w = (kind: string, parent: object) => world({ a: [thread("p", parent), thread("c", { ...running, ...subagentOf("p"), pendingRuntimeRequest: request(kind) })] }).rows().get(A)![0]!;
  const quiet = w("user_input", running);
  assert.deepEqual([quiet.status, quiet.needs_you, quiet.waiter_thread], ["working", undefined, undefined]);
  const loud = w("command", running);
  assert.deepEqual([loud.status, loud.needs_you, loud.waiter_env, loud.waiter_thread, loud.waiter_title, loud.waiter_status], ["approval", 1, A, "c", "Thread c", "approval"]);
  const own = world({ a: [thread("p", { ...running, pendingRuntimeRequest: request("command") }), thread("c", { ...running, ...subagentOf("p"), pendingRuntimeRequest: request("command") })] }).rows().get(A)![0]!;
  assert.deepEqual([own.needs_you, own.waiter_thread], [2, undefined], "the thread itself waits too");
});

// ------------------------------------------------------------------------------------------------------ single situations

const chain = (n: number, more: object = {}) => Array.from({ length: n }, (_, i) => thread(`d${i + 1}`, { ...running, ...more, lineage: { rootThreadId: ThreadId.make("root"), parentThreadId: ThreadId.make(i === 0 ? "root" : `d${i}`), relationshipToParent: "subagent" } }));

test("five levels, and the path up from the lowest", () => {
  const w = world({ a: [thread("root", running), ...chain(5)] });
  const made = tree(w, "root");
  assert.deepEqual(shown(made.nodes, () => true), [1, 2, 3, 4, 5].map((i) => `${i - 1} thread:d${i} running`));
  assert.deepEqual([made.live, made.over], [5, 0]);
  const { up, rel, talks } = mapOrigin(A, w.family().shell(A, "d5")!.source, w.family());
  assert.deepEqual(up!.map((x) => [x.thread, x.rel]), [["root", undefined], ["d1", "subagent"], ["d2", "subagent"], ["d3", "subagent"], ["d4", "subagent"]]);
  assert.deepEqual([rel, talks], ["subagent", true]);
});

test("20 levels name the lowest 16 and say that some are missing", () => {
  const w = world({ a: [thread("root", running), ...chain(20)] });
  const { up, up_cut } = mapOrigin(A, w.family().shell(A, "d20")!.source, w.family());
  assert.deepEqual([up!.length, up!.at(-1)!.thread, up_cut], [16, "d19", true]);
});

test("circles in T3's data end", () => {
  const lineage = (parent: string) => ({ lineage: { rootThreadId: ThreadId.make("root"), parentThreadId: ThreadId.make(parent), relationshipToParent: "subagent" } });
  const w = world({ a: [thread("x", { ...running, ...lineage("y") }), thread("y", { ...running, ...lineage("x") }), thread("z", { ...running, ...lineage("z") })] });
  assert.deepEqual(tree(w, "x").nodes.map((n) => n.thread), ["y"]);
  assert.deepEqual(mapOrigin(A, w.family().shell(A, "x")!.source, w.family()).up!.map((u) => u.thread), ["y"]);
  assert.equal(mapOrigin(A, w.family().shell(A, "z")!.source, w.family()).up, undefined);
});

test("300 agents: 200 stay, the oldest that are over go first, and all are counted", () => {
  const kids = Array.from({ length: 300 }, (_, i) => thread(`k${i}`, { ...(i < 50 ? running : { ...finished, latestRunCompletedAt: ago(i) }), updatedAt: ago(i), ...subagentOf("root") }));
  const made = tree(world({ a: [thread("root", running), ...kids] }), "root");
  assert.deepEqual([made.nodes.length, made.overLimit, made.live, made.over], [200, 100, 50, 250]);
  assert.deepEqual(made.nodes.map((n) => n.thread).sort(), kids.slice(0, 200).map((t) => t.id as string).sort());
  assert.equal(tree(world({ a: [thread("root", running), ...kids.map((t) => ({ ...t, ...running }) as Shell)] }), "root").nodes.length, 200, "even if all work");
});

test("who made an agent decides whether it takes messages, and what cannot be opened says why", () => {
  const w = world({ a: [thread("root", running), thread("own", { ...running, ...subagentOf("root") }), thread("native", { ...running, creationSource: "provider", ...subagentOf("root") })] });
  const { nodes } = tree(w, "root", projectionOf([
    task("s1", { childThreadId: "own" }), task("s2", { childThreadId: "native", origin: "provider_native" }), task("s3", { origin: "provider_native" }),
    task("s4", { remoteChild: { environmentId: "machine-c", threadId: "far", label: "Render box", title: "Render" } }), task("s5", { remoteChild: { environmentId: B, threadId: "near", label: "Server", title: "Build" } }),
  ]));
  const of = (id: string) => { const n = nodes.find((x) => x.id === id)!; return [n.by, n.opens, n.talks, n.why, n.machine, n.title]; };
  assert.deepEqual(of("thread:own"), ["t3", true, true, undefined, undefined, "Thread own"]);
  assert.deepEqual(of("thread:native"), ["provider", true, false, "provider", undefined, "Thread native"]);
  assert.deepEqual(of("subagent:s3"), ["provider", false, false, "no_thread", undefined, "Do s3"]);
  assert.deepEqual(of("remote:machine-c:far"), ["t3", false, false, "not_paired", "Render box", "Render"]);
  assert.deepEqual(of("remote:machine-b:near"), ["t3", true, true, undefined, undefined, "Build"]);
  const native = mapOrigin(A, w.family().shell(A, "native")!.source, w.family());
  assert.deepEqual([native.by, native.talks, native.why], ["provider", false, "provider"]);
});

test("an agent on another machine is one node that says how many work under it", () => {
  const w = world({
    a: [thread("root", running)],
    b: [thread("far", { ...running, activityRunStatus: "waiting", runningSubagentCount: 2, delegatedFrom: { environmentId: A, threadId: ThreadId.make("root"), title: "Root" } }), thread("below", { ...running, ...subagentOf("far") })],
  });
  const { nodes, live } = tree(w, "root", projectionOf([task("s", { remoteChild: { environmentId: B, threadId: "far", label: "Server" }, status: "waiting" })]));
  assert.deepEqual(nodes.map((n) => [n.thread, n.env, n.state, n.waits, n.agents]), [["far", B, "waiting", "agents", 2]]);
  assert.equal(live, 1);
  const { up, rel } = mapOrigin(B, w.family().shell(B, "below")!.source, w.family());
  assert.deepEqual([up!.map((x) => [x.env, x.thread, x.rel]), rel], [[[A, "root", undefined], [B, "far", "delegated"]], "subagent"]);
});

test("side chats and forks stand after the agents and are never over", () => {
  const side = { rootThreadId: ThreadId.make("root"), parentThreadId: ThreadId.make("root"), relationshipToParent: "fork" };
  const w = world({ a: [
    thread("root", running), thread("fork", { ...finished, lineage: side }), thread("chat", { ...finished, lineage: { ...side, sideChat: true } }), thread("agent", { ...finished, ...subagentOf("root") }),
    thread("deep", { ...running, ...subagentOf("chat") }),
  ] });
  const made = tree(w, "root");
  assert.deepEqual(shown(made.nodes, () => true), ["0 thread:agent done", "0 chat:chat idle", "1 thread:deep running", "0 fork:fork idle"]);
  assert.deepEqual([made.live, made.over], [1, 1]);
  const f = w.family();
  assert.deepEqual([mapOrigin(A, f.shell(A, "chat")!.source, f).rel, mapOrigin(A, f.shell(A, "fork")!.source, f).up], ["side_chat", undefined]);
  assert.deepEqual(mapOrigin(A, f.shell(A, "fork")!.source, f).from, { env: A, thread: "root", title: "Thread root", rel: "fork", opens: true });
});

test("a moved thread names the one it was moved from", () => {
  const id = "thread:import:1";
  const w = world({ a: [thread("old", { ...finished, handoff: { state: "departed", handoffId: "h", environmentId: B, threadId: ThreadId.make(id), label: "Server" } })], b: [thread(id, finished)] });
  assert.deepEqual(mapOrigin(B, w.family().shell(B, id)!.source, w.family()).from, { env: A, thread: "old", title: "Thread old", rel: "moved", opens: true });
});

test("a parent that T3 does not list is still there and can be opened", () => {
  const lone = thread("c", { ...running, lineage: { rootThreadId: ThreadId.make("root"), parentThreadId: ThreadId.make("mid"), relationshipToParent: "subagent" } });
  const { up, up_cut } = mapOrigin(A, lone, world({ a: [lone] }).family());
  assert.deepEqual([up, up_cut], [[{ env: A, thread: "mid", title: "A thread that is not listed", opens: true }], true]);
  const far = thread("d", { delegatedFrom: { environmentId: "machine-c", threadId: ThreadId.make("x"), title: "Release" }, linkOrigin: { sessionId: "s", label: "Render box" } });
  assert.deepEqual(mapOrigin(A, far, world({ a: [far] }).family()).up, [{ env: "machine-c", thread: "x", title: "Release", machine: "Render box", opens: false }]);
});

test("a tree of 200 agents beside 2000 threads is made in a few milliseconds", () => {
  const kids = Array.from({ length: 200 }, (_, i) => thread(`k${i}`, { ...running, ...subagentOf(i < 20 ? "root" : `k${i % 20}`) }));
  const w = world({ a: [thread("root", running), ...kids, ...Array.from({ length: 2000 }, (_, i) => thread(`x${i}`))] });
  tree(w, "root");
  const from = performance.now();
  for (let i = 0; i < 20; i++) tree(w, "root");
  const each = (performance.now() - from) / 20;
  console.log(`# ${each.toFixed(1)} ms`);
  assert.ok(each < 60, `${each} ms`);
});
