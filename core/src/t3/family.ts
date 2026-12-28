/** The family of an open thread out of T3's state. T3 is asked for finished agents only while they are looked at. */
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { delegatedChildIsWorking, type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadErrorText, threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, type NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { Agents, Lineage, Row } from "../backend.ts";
import { defined, short } from "../map/item.ts";
import { mapLooseRow, type RowInput } from "../map/row.ts";
import { type Family, mapOrigin, mapTree, type Source } from "../map/tree.ts";
import { restingShell, type Shell } from "./act.ts";
import type { State } from "./state.ts";

export interface FamilyContext {
  registry: AtomRegistry.AtomRegistry;
  state: State;
  paired(env: string): boolean;
  connected(env: string): boolean;
  /** Whether the machine's own list, as sent to the interface, has the thread. */
  listed(env: string, thread: string): boolean;
  rowInput(): RowInput;
  /** Why nothing may be sent to it now, in one word, and what its row says about that. */
  hindrance(env: string, thread: Source): string | undefined;
  rights(env: string, thread: Source, shell: Shell): Partial<Row>;
}

const refOf = (env: string, thread: string) => ({ environmentId: EnvironmentId.make(env), threadId: ThreadId.make(thread) });
const keyOf = (env: string, thread: string): string => threadKey(refOf(env, thread));

/** What T3 holds, read once: the relations that T3 has no selector for are found in one pass. */
export function readFamily({ registry, state, paired }: Pick<FamilyContext, "registry" | "state" | "paired">): Family {
  const { rows, server } = state;
  const all = registry.get(rows.threadShellsAtom);
  const hidden = registry.get(rows.hiddenThreadKeysAtom);
  const forks = new Map<string, EnvironmentThreadShell[]>();
  const elsewhere = new Map<string, EnvironmentThreadShell[]>();
  const departed = new Map<string, EnvironmentThreadShell>();
  const put = (map: Map<string, EnvironmentThreadShell[]>, key: string, t: EnvironmentThreadShell): void => void (map.get(key)?.push(t) ?? map.set(key, [t]));
  for (const t of all) {
    const { parentThreadId, relationshipToParent, sideChat } = t.lineage;
    if (relationshipToParent === "fork" && sideChat !== true && parentThreadId !== null) put(forks, keyOf(t.environmentId, parentThreadId), t);
    if (t.delegatedFrom != null && t.delegatedFrom.environmentId !== t.environmentId) put(elsewhere, keyOf(t.delegatedFrom.environmentId, t.delegatedFrom.threadId), t);
    if (t.handoff?.state === "departed") departed.set(keyOf(t.handoff.environmentId, t.handoff.threadId), t);
  }
  const shell: Family["shell"] = (env, thread) => registry.get(rows.threadShellAtom(refOf(env, thread))) ?? undefined;
  return {
    shell, paired,
    agents: (env, thread) => registry.get(rows.descendantSubagentsAtom(refOf(env, thread))),
    // T3 keeps the old rows in that list while only their state changes.
    sideChats: (env, thread) => registry.get(rows.sideChatsAtom(refOf(env, thread))).map((s) => shell(env, s.id) ?? s),
    forks: (env, thread) => forks.get(keyOf(env, thread)) ?? [],
    elsewhere: (env, thread) => elsewhere.get(keyOf(env, thread)) ?? [],
    departed: (env, thread) => departed.get(keyOf(env, thread)),
    hidden: (env, thread) => hidden.has(keyOf(env, thread)),
    provider: (env, instance) => registry.get(server.configValueAtom(EnvironmentId.make(env)))?.providers.find((p) => p.instanceId === instance),
  };
}

/** Remote tasks that ended while their thread is at work again, as T3's web client finds them (apps/web/src/state/entities.ts). */
function reopened(subagents: OrchestrationV2ThreadProjection["subagents"], family: Family): ReadonlySet<NodeId> {
  const out = new Set<NodeId>();
  const seen = new Set<string>();
  // Later messages to one remote thread are tasks of their own; only the newest shows the work.
  for (const task of subagents.toReversed()) {
    const child = task.remoteChild;
    if (child === undefined || seen.has(keyOf(child.environmentId, child.threadId))) continue;
    seen.add(keyOf(child.environmentId, child.threadId));
    const shell = family.shell(child.environmentId, child.threadId);
    if (task.completedAt !== null && shell?.connectionPhase === "connected" && delegatedChildIsWorking(shell.source)) out.add(task.id);
  }
  return out;
}

/** For a thread T3's list leaves out because it rests. As soon as it works, T3 sends its row. */
function restingRow({ thread: t, runs }: OrchestrationV2ThreadProjection, project: string | undefined): Row {
  const last = runs.findLast((r) => r.status !== "rolled_back" && r.status !== "queued");
  return defined<Row>({
    id: t.id, title: short(t.title), project: t.projectId, project_name: project && short(project), status: last?.status === "failed" ? "failed" : "ready", section: "active",
    provider: short(t.providerInstanceId), model: short(t.modelSelection.model) || undefined, updated_ms: DateTime.toEpochMillis(t.updatedAt),
    parent_env: t.delegatedFrom?.environmentId, parent_thread: t.delegatedFrom?.threadId ?? t.lineage.parentThreadId,
  });
}

export class OpenFamily {
  #c: FamilyContext;
  #env: string;
  #thread: string;
  #changed: () => void;
  #stops: (() => void)[];
  /** Ends the reading of the whole family. */
  #release: (() => void) | null = null;
  #made: { from: readonly unknown[]; lineage: Lineage | undefined; agents: Agents } | null = null;

  constructor(c: FamilyContext, env: string, thread: string, changed: () => void) {
    this.#c = c;
    this.#env = env;
    this.#thread = thread;
    this.#changed = changed;
    const watch = (atom: Atom.Atom<unknown>): (() => void) => c.registry.subscribe(atom, changed);
    const { environmentId, threadId } = refOf(env, thread);
    this.#stops = [watch(c.state.threads.stateAtom(environmentId, threadId)), watch(c.state.rows.threadShellsAtom)];
  }

  close(): void {
    this.look(false);
    for (const stop of this.#stops) stop();
  }

  look(on: boolean): void {
    this.#release?.();
    this.#release = null;
    this.#made = null;
    if (!on) return;
    const { registry, state } = this.#c;
    const { environmentId, threadId } = refOf(this.#env, this.#thread);
    // T3 asks again here if the last answer was a failure.
    const unmount = state.families.mount(registry, environmentId, threadId);
    const stop = registry.subscribe(state.families.familyAtom(environmentId, threadId), this.#changed);
    this.#release = () => (stop(), unmount());
  }

  lineage(): Lineage | undefined {
    return this.#make().lineage;
  }

  agents(): Agents | undefined {
    return this.#release === null ? undefined : this.#make().agents;
  }

  #make() {
    const { registry, state, connected, listed, paired, rowInput, hindrance, rights } = this.#c;
    const { environmentId, threadId } = refOf(this.#env, this.#thread);
    const [env, thread] = [this.#env, this.#thread];
    const held = AsyncResult.getOrElse(registry.get(state.threads.stateAtom(environmentId, threadId)), () => null);
    const projection = held === null ? null : Option.getOrNull(held.data);
    const shell = registry.get(state.rows.threadShellAtom({ environmentId, threadId })) ?? undefined;
    const source: Source | undefined = shell?.source ?? projection?.thread;
    const read = this.#release === null ? "off" : registry.get(state.families.familyAtom(environmentId, threadId));
    const from = [
      projection?.thread, projection?.runs, projection?.subagents, registry.get(state.rows.threadShellsAtom), registry.get(state.rows.hiddenThreadKeysAtom),
      registry.get(state.server.configValueAtom(environmentId)), read, connected(env), paired(env), listed(env, thread), held?.error,
      source && hindrance(env, source),
    ];
    if (this.#made !== null && from.every((x, i) => x === this.#made!.from[i])) return this.#made;

    const family = readFamily(this.#c);
    const asked = read === "off" ? "off" : threadFamilyRead(read);
    const complete = asked === "settled";
    const tree = mapTree({ env, thread, projection, reopened: projection === null ? new Set() : reopened(projection.subagents, family), complete, family });
    let row: Row | undefined;
    if (!listed(env, thread)) {
      if (shell !== undefined) row = { ...mapLooseRow(shell, rowInput(), new Date()), ...rights(env, shell.source, shell) };
      else if (projection !== null) row = { ...restingRow(projection, rowInput().projectName(env, projection.thread.projectId)), ...rights(env, projection.thread, restingShell(projection)) };
    }
    const lineage = source && defined<Lineage>({
      ...mapOrigin(env, source, family), row, live: tree.live, needs_you: tree.needsYou || undefined, over: tree.over, complete: (complete && projection !== null) || undefined,
    });
    const error = held === null ? null : Option.getOrNull(held.error);
    const failure = !paired(env) ? "This machine is not paired" : projection === null && error !== null ? threadErrorText(error) : asked === "failed" ? "The server did not list this thread's agents" : undefined;
    const agents = defined<Agents>({
      state: failure !== undefined && (connected(env) || !paired(env)) ? "failed" : !connected(env) ? "cached" : complete && projection !== null ? "live" : "loading",
      items: tree.nodes, over_limit: tree.overLimit || undefined, text: connected(env) || !paired(env) ? failure && short(failure) : undefined,
    });
    return (this.#made = { from, lineage, agents });
  }
}
