/** T3's list as rows. Which threads are listed, their status, section and order all come from T3's own selectors. */
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { partitionThreadList, resolveThreadListWokeAt } from "@t3tools/client-runtime/state/thread-list";
import { hasUnseenCompletion, resolveThreadListRowStatus, resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { Row } from "../backend.ts";
import { LIMITS, THREAD_STATUS } from "../protocol.ts";
import { shortId } from "../text.ts";
import { defined, short } from "./item.ts";
import { mapPull, pullsOf } from "./pull.ts";

export interface RowInput {
  /** Threads of every machine: groups and their icons reach across machines. */
  threads: readonly EnvironmentThreadShell[];
  delegatedUnderParent: ReadonlySet<string>;
  projectName(env: string, project: string): string | undefined;
  groupIcon(group: string): string | undefined;
  /** Rows of subagents, side chats and workflow steps under a thread. */
  children(thread: EnvironmentThreadShell): readonly EnvironmentThreadShell[];
  preview(env: string, thread: string): string | undefined;
  /** How the machine calls a model and how hard it thinks. */
  named(env: string, model: ModelSelection): Pick<Row, "model_name" | "effort" | "effort_name">;
}

const time = (iso: string | null | undefined): number | undefined => (iso ? Date.parse(iso) || undefined : undefined);

/** The rows of every machine in T3's order, by machine. */
export function mapRows(input: RowInput, now: Date): Map<string, Row[]> {
  const at = now.toISOString();
  // The Working shelf is a setting of each T3 client. It is on as shipped, and this client has no settings.
  const list = partitionThreadList({ threads: input.threads, now: at, delegatedUnderParent: input.delegatedUnderParent, workingShelfEnabled: true });
  const sections = [
    ["pinned", list.pinnedThreads], ["active", list.activeThreads], ["working", list.workingThreads], ["snoozed", list.snoozedThreads], ["settled", list.settledThreads],
  ] as const;
  const out = new Map<string, Row[]>();
  for (const [section, threads] of sections) {
    threads.forEach((thread, place) => {
      const rows = out.get(thread.environmentId) ?? [];
      out.set(thread.environmentId, rows);
      // T3's rank, not its sort key: only the finished order includes how it keeps groups together.
      rows.push(mapRow(thread, section, String(place).padStart(5, "0"), at, input));
    });
  }
  return out;
}

/** The row of a thread that no list has. Its section is the one T3 would give it as a thread of its own. */
export function mapLooseRow(t: EnvironmentThreadShell, input: RowInput, now: Date): Row {
  const alone = { ...t, archivedAt: null, delegatedFrom: undefined, lineage: { rootThreadId: t.id, parentThreadId: null, relationshipToParent: null } } as EnvironmentThreadShell;
  const at = now.toISOString();
  const list = partitionThreadList({ threads: [alone], now: at, delegatedUnderParent: new Set(), workingShelfEnabled: true });
  const section = list.pinnedThreads.length ? "pinned" : list.workingThreads.length ? "working" : list.snoozedThreads.length ? "snoozed" : list.settledThreads.length ? "settled" : "active";
  const { order: _order, ...row } = mapRow(t, section, "", at, input);
  return row;
}

function mapRow(t: EnvironmentThreadShell, section: Row["section"], order: string, now: string, input: RowInput): Row {
  const word: string = resolveThreadListRowStatus(t);
  const status = (THREAD_STATUS as readonly string[]).includes(word) ? (word as Row["status"]) : "other";
  const children = input.children(t);
  const own = waiting(t);
  const { asking, waiter } = waitsBelow(t, children);
  const run = t.runtime?.activeRunId;
  const pulls = pullsOf(t.pullRequests);
  return defined<Row>({
    id: t.id, title: short(t.title), project: t.projectId, project_name: nonEmpty(input.projectName(t.environmentId, t.projectId)),
    group: t.group?.id, group_name: nonEmpty(t.group?.name), group_icon: t.group ? nonEmpty(input.groupIcon(t.group.id)) : undefined,
    status, reason: status === "other" ? short(word) : undefined, unread: hasUnseenCompletion(t) || undefined, woke: resolveThreadListWokeAt(t, { now }) !== null || undefined,
    section, pinned: t.pinnedAt !== null || undefined, order, snoozed_until_ms: time(t.snoozedUntil), settled: section === "settled" || undefined,
    error: word === "failed" || word === "limited" ? nonEmpty(t.source.lastError) : undefined, limit_reset_ms: time(t.source.usageLimitResetAt),
    preview: nonEmpty(t.source.latestVisibleMessage?.text ?? input.preview(t.environmentId, t.id)),
    needs_you: own + asking.reduce((a, c) => a + Math.max(1, waiting(c)), 0) || undefined,
    // T3's row names one runtime request even when several wait.
    needs_you_min: [t, ...asking].some(hasRequest) || undefined,
    agents: t.runningSubagentCount || undefined, tasks: t.pendingBackgroundTasks.length || undefined,
    provider: short(t.providerInstanceId), model: nonEmpty(t.modelSelection.model), ...input.named(t.environmentId, t.modelSelection),
    run: run && shortId(run), run_since_ms: run ? time(t.runtime?.activityStartedAt) : undefined, updated_ms: time(t.updatedAt) ?? 0,
    parent_env: t.delegatedFrom?.environmentId, parent_thread: t.delegatedFrom?.threadId ?? t.lineage.parentThreadId,
    waiter_env: waiter?.shell.environmentId, waiter_thread: waiter?.shell.id, waiter_title: waiter && short(waiter.shell.title), waiter_status: waiter?.word,
    pulls: pulls.length > 0 ? pulls.slice(0, LIMITS.pulls).map(mapPull) : undefined,
  });
}

/**
 * Which threads below call the user in the place of `t`, and the first of them. T3 marks the row only if so: a question
 * that an agent asks while its coordinator works is the coordinator's to answer.
 */
function waitsBelow(t: EnvironmentThreadShell, children: readonly EnvironmentThreadShell[]) {
  if (t.pendingSubagentRequest === null) return { asking: [], waiter: undefined };
  const own = resolveThreadRequest({ ...t, pendingSubagentRequest: null });
  const all = children.map((shell): { shell: EnvironmentThreadShell; word: NonNullable<Row["waiter_status"]> } => ({ shell, word: resolveThreadRequest({ ...shell, pendingSubagentRequest: null }) ?? "input" }));
  // T3 says only the strongest word. Questions beside an approval may be a coordinator's, so they are not counted.
  const loud = all.filter((c) => (c.word === "approval") === (t.pendingSubagentRequest === "approval"));
  const shown = resolveThreadRequest(t);
  return { asking: loud.map((c) => c.shell), waiter: shown === own ? undefined : (loud.find((c) => c.word === shown) ?? loud[0]) };
}

const nonEmpty = (s: string | null | undefined): string | undefined => (s ? short(s) || undefined : undefined);

/** The server renews its logins by itself, so `auth_refresh` asks nobody. */
const hasRequest = (t: EnvironmentThreadShell): boolean => t.source.pendingRuntimeRequest !== null && t.source.pendingRuntimeRequest.kind !== "auth_refresh";

const AT_WORK = new Set(["preparing", "queued", "starting", "running", "waiting"]);
/** T3's server calls every plan actionable that no newer one replaced. As in T3's web client it waits only in plan mode, after its run. */
export function planWaits(t: Pick<EnvironmentThreadShell, "hasActionableProposedPlan" | "interactionMode" | "latestRun" | "runtime">): boolean {
  const run = t.latestRun;
  return t.hasActionableProposedPlan && t.interactionMode === "plan" && run !== null && !AT_WORK.has(run.status) && t.runtime?.activeRunId !== run.runId;
}

/** How many things of its own a thread waits for a person with. */
export function waiting(t: EnvironmentThreadShell): number {
  return (hasRequest(t) ? 1 : 0) + (t.pendingGuestMessageCount ?? 0) + t.pendingBackgroundTasks.filter((x) => x.needsUserAction).length + (planWaits(t) ? 1 : 0);
}
