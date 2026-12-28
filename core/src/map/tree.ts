/**
 * The agents under a thread, and where the thread itself comes from. Which agents there are, their state, timing and order
 * come from T3's own overview; this file turns its rows into nodes that name the one above them, and adds what T3 shows in
 * other places: side chats, forks, and agents that an agent started on another machine.
 */
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { formatSubagentDisplayTitle, resolveSubagentMetadata, subagentDetailPreview } from "@t3tools/client-runtime/state/subagent-display";
import { isTerminalSubagentStatus, promptTitle, type SubagentWorkflowGroup } from "@t3tools/client-runtime/state/subagentRuntime";
import { deriveThreadSubagentsOverview, normalizeSubagentStatus, type ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { type NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMovedThreadId, isOrchestrationV2WorkActive, type OrchestrationV2AppThread, type OrchestrationV2ThreadProjection, type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import type { Lineage } from "../backend.ts";
import { type Ancestor, LIMITS, type Node } from "../protocol.ts";
import { shortId } from "../text.ts";
import { defined, short } from "./item.ts";
import { waiting } from "./row.ts";

type Shell = OrchestrationV2ThreadShell;
/** What the shell and the full thread both tell. An idle agent has no shell. */
export type Source = Pick<OrchestrationV2AppThread, "id" | "title" | "lineage" | "creationSource" | "forkedFrom"> & Pick<Shell, "delegatedFrom" | "linkOrigin">;

/** The threads T3 holds, of every machine. */
export interface Family {
  shell(env: string, thread: string): EnvironmentThreadShell | undefined;
  /** T3's `descendantSubagentsAtom`: agents under a thread on its own machine, at any depth. */
  agents(env: string, thread: string): readonly Shell[];
  sideChats(env: string, thread: string): readonly EnvironmentThreadShell[];
  forks(env: string, thread: string): readonly EnvironmentThreadShell[];
  /** Threads that this one started on other machines. */
  elsewhere(env: string, thread: string): readonly EnvironmentThreadShell[];
  /** The one a thread was moved from. */
  departed(env: string, thread: string): EnvironmentThreadShell | undefined;
  hidden(env: string, thread: string): boolean;
  paired(env: string): boolean;
  provider(env: string, instance: string): ServerProvider | undefined;
}

export interface TreeInput {
  env: string;
  thread: string;
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  /** Remote tasks that ended and whose thread is at work again. */
  reopened: ReadonlySet<NodeId>;
  /** T3 has answered with the whole family. */
  complete: boolean;
  family: Family;
}

export interface Tree {
  nodes: Node[];
  overLimit: number;
  live: number;
  needsYou: number;
  over: number;
}

const STATES: Record<ReturnType<typeof normalizeSubagentStatus>, Node["state"]> = {
  idle: "idle", pending: "pending", running: "running", waiting: "waiting", completed: "done", failed: "failed", cancelled: "cancelled", interrupted: "interrupted",
};
export const AT_WORK: ReadonlySet<Node["state"]> = new Set(["pending", "running", "waiting"]);
const ms = (t: DateTime.Utc | null | undefined): number | undefined => (t ? DateTime.toEpochMillis(t) : undefined);
const name = (s: string | null | undefined): string | undefined => (s && short(s)) || undefined;
const keyOf = (env: string, thread: string): string => JSON.stringify([env, thread]);

/** What an agent itself waits for, by its thread's row: the words T3 marks it with, or what else holds it. */
function waits(shell: EnvironmentThreadShell | undefined, asks: boolean, state: Node["state"]): Pick<Node, "waits" | "waits_text" | "needs_you"> {
  if (shell === undefined) return state === "waiting" ? { waits: "other" } : {};
  const held = shell.pendingBackgroundTasks.find((t) => t.description);
  if (asks) {
    // Without what its own agents ask: those have nodes of their own.
    const word = resolveThreadRequest({ ...shell, pendingSubagentRequest: null }) ?? "input";
    return { waits: word, needs_you: Math.max(1, waiting(shell)), ...(word === "action" && held?.description ? { waits_text: short(held.description) } : {}) };
  }
  if (state !== "waiting") return {};
  if ((shell.runningSubagentCount ?? 0) > 0) return { waits: "agents" };
  if (shell.blockedOnThreadWait === true) return { waits: "thread" };
  if (shell.pendingBackgroundTasks.length > 0) return { waits: "tasks", ...(held?.description ? { waits_text: short(held.description) } : {}) };
  return { waits: "other" };
}

/** Whether T3 marks a side chat for its user: any request but a login the server renews, a wait only the user can end, a guest. */
const chatAsks = (s: EnvironmentThreadShell): boolean => waiting(s) > 0;

export function mapTree(input: TreeInput): Tree {
  const { family } = input;
  const nodes: Node[] = [];
  const places = new Map<string | undefined, number>();
  const threads = new Set([keyOf(input.env, input.thread)]);
  const ids = new Set<string>();

  const add = (node: Omit<Node, "order">): string | undefined => {
    if (ids.has(node.id)) return undefined;
    ids.add(node.id);
    if (node.thread !== undefined) threads.add(keyOf(node.env!, node.thread));
    const place = places.get(node.under) ?? 0;
    places.set(node.under, place + 1);
    // A place and not T3's sort time, which changes with every word an agent writes.
    nodes.push(defined<Node>({ ...node, order: String(place).padStart(5, "0") }));
    return node.id;
  };

  /** Where a node leads, and whether it takes messages. */
  const door = (env: string, thread: string | null | undefined, provider: boolean, machine?: string): Pick<Node, "env" | "thread" | "machine" | "opens" | "talks" | "why"> => {
    if (!thread) return { opens: false, talks: false, why: "no_thread" };
    if (!family.paired(env)) return defined({ env, thread, machine: name(machine), opens: false, talks: false, why: "not_paired" });
    return { env, thread, opens: true, talks: !provider, ...(provider ? { why: "provider" } : {}) };
  };

  const model = (env: string, row: Pick<ThreadSubagentOverviewRow, "subagent" | "childShell">): Pick<Node, "provider" | "model"> => {
    const { subagent, childShell } = row;
    const selection = subagent?.modelSelection ?? (subagent?.model?.trim() ? undefined : childShell?.modelSelection);
    const instance = selection?.instanceId ?? subagent?.providerInstanceId ?? childShell?.providerInstanceId;
    const provider = instance === undefined ? undefined : family.provider(env, instance);
    const known = resolveSubagentMetadata({ model: subagent?.model ?? null, modelSelection: selection, provider });
    return { provider: name(provider?.displayName ?? instance), model: known.modelSlug === null ? undefined : name(known.modelLabel) } as Pick<Node, "provider" | "model">;
  };

  /** One line, as short as T3 makes it. */
  const words = (status: ThreadSubagentOverviewRow["status"], subagent: ThreadSubagentOverviewRow["subagent"], shell: Shell | null | undefined): string | undefined => {
    const said = shell?.latestVisibleMessage?.role === "assistant" ? shell.latestVisibleMessage.text : null;
    return name((subagent && subagentDetailPreview(subagent)) ?? subagentDetailPreview({ status, progress: said }));
  };

  const steps = (group: SubagentWorkflowGroup, env: string, under: string, descendants: ReadonlyMap<ThreadId, readonly ThreadSubagentOverviewRow[]>): void => {
    for (const { title, members } of [...group.phases, { title: undefined, members: group.unphasedMembers }]) {
      for (const m of members) {
        const shell = m.childThreadId === null ? undefined : family.shell(env, m.childThreadId);
        const detail = isTerminalSubagentStatus(m.status) ? (m.error ?? m.result ?? m.progress) : m.progress;
        const state = STATES[m.status];
        const id = add({
          id: shortId(`step:${m.id}`), under, kind: "step", by: "provider", phase: name(title), title: name(m.title) ?? "Step", state,
          ...door(env, m.childThreadId, shell === undefined || sideThreadKindOf(shell.source) === "provider-subagent"),
          model: name(m.model), ...waits(shell, false, state), text: name(subagentDetailPreview({ status: m.status, progress: detail })),
          since_ms: m.startedAt === null ? undefined : Date.parse(m.startedAt), ended_ms: m.completedAt === null ? undefined : Date.parse(m.completedAt),
        } as Omit<Node, "order">);
        if (id === undefined || m.childThreadId === null) continue;
        agents(env, descendants.get(ThreadId.make(m.childThreadId)) ?? [], id, descendants);
        beside(env, m.childThreadId, id);
      }
    }
  };

  /** T3's rows, which stand in the order they are shown in, each after the one above it. */
  const agents = (env: string, rows: readonly ThreadSubagentOverviewRow[], top: string | undefined, descendants: ReadonlyMap<ThreadId, readonly ThreadSubagentOverviewRow[]>): void => {
    // T3 counts the rows under a workflow's step from 1.
    const from = rows[0]?.depth ?? 0;
    const path: (string | undefined)[] = [top];
    for (const row of rows) {
      const { subagent, childShell, workflowGroup } = row;
      path.length = row.depth - from + 1;
      const under = path[row.depth - from];
      const remote = subagent?.remoteChild;
      const at = remote?.environmentId ?? env;
      const thread = remote?.threadId ?? row.childThreadId;
      const shell = thread === null ? undefined : family.shell(at, thread);
      const native = remote === undefined && (childShell === null ? subagent?.origin === "provider_native" : sideThreadKindOf(childShell) === "provider-subagent");
      const asks = shell !== undefined && subagentRequest(shell.source) !== null;
      const parked = row.status === "idle" && row.rawSubagent?.parked === true;
      const state = asks || parked ? "waiting" : STATES[row.status];
      const title = remote === undefined
        ? (name(workflowGroup?.workflow.workflowName) ?? name(childShell?.title) ?? name(subagent?.title) ?? (subagent?.prompt.trim() ? promptTitle(subagent.prompt) : undefined))
        : (name(shell?.title) ?? name(subagent!.title) ?? name(remote.title));
      const id = add({
        id: shortId(row.key), under, kind: workflowGroup === null ? "subagent" : "workflow", by: native ? "provider" : "t3",
        title: name(formatSubagentDisplayTitle(title ?? "")) ?? "Subagent", state,
        ...door(at, thread, native, remote?.label), ...model(at, row), ...waits(shell, asks, state), text: words(row.status, subagent, childShell),
        // Its own tree has them, but this one does not.
        agents: remote === undefined ? undefined : shell?.runningSubagentCount || undefined,
        since_ms: ms(row.startedAt), ended_ms: ms(row.completedAt),
      } as Omit<Node, "order">);
      path.push(id ?? under);
      if (id === undefined) continue;
      if (workflowGroup !== null) steps(workflowGroup, at, id, descendants);
      if (remote === undefined && thread !== null) pending.push(() => beside(env, thread, id));
    }
  };

  /** Side chats and the like of a thread, after its agents. */
  const pending: (() => void)[] = [];
  const one = (shell: EnvironmentThreadShell, id: string, under: string | undefined, kind: "side_chat" | "fork" | "subagent"): string | undefined => {
    const { environmentId: env, id: thread } = shell;
    if (threads.has(keyOf(env, thread)) || shell.archivedAt !== null || family.hidden(env, thread)) return undefined;
    const status = normalizeSubagentStatus(shell.source.activityRunStatus ?? shell.source.status);
    const active = isOrchestrationV2WorkActive(status);
    const asks = kind === "subagent" ? subagentRequest(shell.source) !== null : chatAsks(shell);
    // A conversation is never over.
    const state = asks ? "waiting" : active || kind === "subagent" ? STATES[status] : "idle";
    return add({
      id: shortId(id), under, kind, by: "t3", title: name(formatSubagentDisplayTitle(shell.title)) ?? "Untitled", state, ...door(env, thread, false),
      ...model(env, { subagent: null, childShell: shell.source }), ...waits(shell, asks, state), text: words(status, null, shell.source),
      agents: kind === "side_chat" ? undefined : shell.source.runningSubagentCount || undefined,
      since_ms: ms(active ? shell.source.activityRunStartedAt : shell.source.latestRunStartedAt), ended_ms: active ? undefined : ms(shell.source.latestRunCompletedAt),
    } as Omit<Node, "order">);
  };
  const latest = (all: readonly EnvironmentThreadShell[]): EnvironmentThreadShell[] =>
    all.map((s) => ({ s, active: isOrchestrationV2WorkActive(normalizeSubagentStatus(s.source.activityRunStatus ?? s.source.status)), at: ms(s.source.updatedAt)! }))
      .sort((a, b) => Number(b.active) - Number(a.active) || b.at - a.at || (a.s.id < b.s.id ? -1 : 1)).map(({ s }) => s);
  const beside = (env: string, thread: string, under: string | undefined): void => {
    for (const s of latest(family.elsewhere(env, thread))) {
      // The open thread's own record is the better one, and says which of them were taken back.
      if (under === undefined && input.projection !== null) break;
      one(s, `remote:${s.environmentId}:${s.id}`, under, "subagent");
    }
    for (const s of latest(family.sideChats(env, thread))) {
      const id = one(s, `chat:${s.id}`, under, "side_chat");
      if (id === undefined) continue;
      const own = overview(env, s.id, null, family);
      agents(env, own.rows, id, own.workflowMemberDescendants);
      beside(env, s.id, id);
    }
  };
  const overview = (env: string, thread: string, projection: TreeInput["projection"], from: Family) =>
    deriveThreadSubagentsOverview({
      currentThreadId: ThreadId.make(thread), projection, shells: from.agents(env, thread), isThreadHidden: (id) => from.hidden(env, id),
      ...(projection === null ? {} : { reopenedRemoteTaskIds: input.reopened, childShellsComplete: input.complete }),
    });

  const own = overview(input.env, input.thread, input.projection, family);
  agents(input.env, own.rows, undefined, own.workflowMemberDescendants);
  beside(input.env, input.thread, undefined);
  while (pending.length > 0) pending.shift()!();
  // Threads of their own, named here because they come from this one.
  for (const s of latest(family.forks(input.env, input.thread))) one(s, `fork:${s.id}`, undefined, "fork");

  const counted = nodes.filter((n) => n.kind !== "fork");
  const live = counted.filter((n) => AT_WORK.has(n.state));
  return {
    ...bounded(nodes, LIMITS.nodes), live: live.length, needsYou: live.filter((n) => n.needs_you !== undefined).length,
    over: counted.filter((n) => !AT_WORK.has(n.state) && n.state !== "idle").length,
  };
}

/** Leaves out the oldest that are over and have nothing under them, then, if all are at work, the last ones without children. */
export function bounded(nodes: Node[], max: number): { nodes: Node[]; overLimit: number } {
  let kept = nodes;
  while (kept.length > max) {
    const parents = new Set(kept.map((n) => n.under));
    const leaves = kept.filter((n) => !parents.has(n.id));
    const idle = leaves.filter((n) => !AT_WORK.has(n.state));
    const oldest = (idle.length > 0 ? idle : leaves).map((n, i) => ({ n, i })).sort((a, b) => (a.n.ended_ms ?? a.n.since_ms ?? 0) - (b.n.ended_ms ?? b.n.since_ms ?? 0) || b.i - a.i);
    const gone = new Set(oldest.slice(0, kept.length - max).map(({ n }) => n.id));
    kept = kept.filter((n) => !gone.has(n.id));
  }
  return { nodes: kept, overLimit: nodes.length - kept.length };
}

interface Above { env: string; thread: string; rel: NonNullable<Lineage["rel"]>; title?: string | undefined; machine?: string | undefined }

/** The thread it lives inside. A fork does not live in the one it came from. */
function above(env: string, s: Source): Above | undefined {
  const { parentThreadId: parent, relationshipToParent, sideChat, workflowStep } = s.lineage;
  if (parent !== null && parent !== s.id && (relationshipToParent === "subagent" || sideChat === true || workflowStep === true)) {
    return { env, thread: parent, rel: sideChat === true ? "side_chat" : workflowStep === true ? "step" : "subagent" };
  }
  const from = s.delegatedFrom;
  return from && { env: from.environmentId, thread: from.threadId, rel: "delegated", title: from.title, machine: s.linkOrigin?.label };
}

export type Origin = Pick<Lineage, "up" | "up_cut" | "rel" | "from" | "by" | "talks" | "why">;

/** Where a thread comes from, and whether it takes messages by its nature. */
export function mapOrigin(env: string, source: Source, family: Pick<Family, "shell" | "paired" | "departed">): Origin {
  const seen = new Set([keyOf(env, source.id)]);
  const named = (a: Above, title: string | undefined): Ancestor =>
    defined<Ancestor>({ env: a.env, thread: a.thread, title: name(title) ?? name(a.title) ?? "A thread that is not listed", machine: family.paired(a.env) ? undefined : name(a.machine), opens: family.paired(a.env) });
  const up: Ancestor[] = [];
  const first = above(env, source);
  let cut = false;
  let from: Source = source;
  for (let next = first; next !== undefined; ) {
    if (seen.has(keyOf(next.env, next.thread))) break;
    if (up.length === LIMITS.up) {
      cut = true;
      break;
    }
    seen.add(keyOf(next.env, next.thread));
    const shell = family.shell(next.env, next.thread)?.source;
    const entry = named(next, shell?.title);
    up.unshift(entry);
    if (shell === undefined) {
      // On its own machine a thread names the top of its family, so that a gap is known.
      cut = next.rel !== "delegated" && from.lineage.rootThreadId !== next.thread;
      break;
    }
    from = shell;
    const higher = above(next.env, shell);
    if (higher !== undefined && !seen.has(keyOf(higher.env, higher.thread))) entry.rel = higher.rel;
    next = higher;
  }
  const native = sideThreadKindOf(source) === "provider-subagent";
  return defined<Origin>({
    up: up.length > 0 ? up : undefined, up_cut: cut || undefined, rel: up.length > 0 ? first!.rel : undefined, from: cameFrom(env, source, family),
    by: native ? "provider" : up.length > 0 ? "t3" : undefined, talks: !native, why: native ? "provider" : undefined,
  });
}

function cameFrom(env: string, s: Source, family: Pick<Family, "shell" | "paired" | "departed">): Ancestor | undefined {
  const left = isMovedThreadId(s.id) ? family.departed(env, s.id) : undefined;
  if (left !== undefined) return { env: left.environmentId, thread: left.id, title: short(left.title), rel: "moved", opens: family.paired(left.environmentId) };
  const { parentThreadId, relationshipToParent, sideChat } = s.lineage;
  if (relationshipToParent !== "fork" || sideChat === true || parentThreadId === null || parentThreadId === s.id) return undefined;
  return { env, thread: parentThreadId, title: name(family.shell(env, parentThreadId)?.title) ?? "A thread that is not listed", rel: "fork", opens: true };
}
