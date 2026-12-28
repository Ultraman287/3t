/** T3's list as its own clients build it, from invented snapshots, and the core's rows from the very same atoms. */
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadGroupIcons } from "@t3tools/client-runtime/state/thread-groups";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { initializeGT } from "gt-i18n";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { v2ShellSnapshot, v2ThreadShell } from "t3-test-data";
import { withoutFamilies } from "../core/src/map/held.ts";
import { mapRows } from "../core/src/map/row.ts";
import { readFamily } from "../core/src/t3/family.ts";

// As core/src/main.ts does before anything else.
initializeGT({ defaultLocale: "en" });

export const A = EnvironmentId.make("machine-a");
export const B = EnvironmentId.make("machine-b");
export const NOW = Date.parse("2026-12-25T12:00:00.000Z");
export const ago = (minutes: number) => DateTime.makeUnsafe(NOW - minutes * 60_000);

export type Shell = OrchestrationV2ThreadShell;
export function thread(id: string, more: object = {}): Shell {
  const own = ThreadId.make(id);
  return {
    ...v2ThreadShell, id: own, title: `Thread ${id}`, lineage: { rootThreadId: own, parentThreadId: null, relationshipToParent: null },
    createdAt: ago(600), updatedAt: ago(5), lastVisitedAt: ago(1), ...more,
  } as Shell;
}
export const subagentOf = (parent: string) => ({ lineage: { rootThreadId: ThreadId.make(parent), parentThreadId: ThreadId.make(parent), relationshipToParent: "subagent" } });
export const running = { latestRunId: "run-1", activeRunId: "run-1", activityRunStatus: "running", status: "running", latestRunRequestedAt: ago(9), latestRunStartedAt: ago(9), latestRunCompletedAt: null };
export const finished = { latestRunId: "run-1", activeRunId: null, activityRunStatus: null, status: "completed", latestRunRequestedAt: ago(9), latestRunStartedAt: ago(9), latestRunCompletedAt: ago(5) };
export const request = (kind: string) => ({ id: "request-1", kind, createdAt: ago(3), blocking: true });

/** `extra`: threads T3 holds only because their family is looked at. */
export interface World { a: readonly Shell[]; b?: readonly Shell[]; extra?: { a?: readonly Shell[]; b?: readonly Shell[] }; hiddenTags?: readonly string[]; groupsOffAt?: string; phaseOfB?: string }

export function world({ a, b = [], extra = {}, hiddenTags, groupsOffAt, phaseOfB = "connected" }: World) {
  const registry = AtomRegistry.make();
  const snapshots = new Map(([[A, [...a, ...(extra.a ?? [])]], [B, [...b, ...(extra.b ?? [])]]] as const).map(([id, threads]) => [id, Atom.make({ ...v2ShellSnapshot, threads })]));
  const phases = new Map([[A, Atom.make("connected")], [B, Atom.make(phaseOfB)]]);
  const target = (environmentId: EnvironmentId) => new PrimaryConnectionTarget({ environmentId, label: "Same name", httpBaseUrl: "https://example.test", wsBaseUrl: "wss://example.test" });
  const catalogValueAtom = Atom.make({ isReady: true, entries: new Map([A, B].map((id) => [id, { target: target(id), profile: Option.none(), enabled: true }])) });
  const none = Atom.make(null);
  const unread = Atom.make(AsyncResult.initial());
  const atoms = createEnvironmentThreadShellAtoms({
    catalogValueAtom, connectionPhaseAtom: (id: EnvironmentId) => phases.get(id)!, snapshotAtom: (id: EnvironmentId) => snapshots.get(id)!,
    shellStateAtom: () => Atom.make({ status: "live", removedAt: new Map() }), threadFamilyAtom: () => unread,
    hiddenThreadTagsAtom: (id: EnvironmentId) => Atom.make(id === A ? (hiddenTags ?? null) : null), threadGroupsEnabledAtom: (id: EnvironmentId) => Atom.make(id !== groupsOffAt),
  } as never);
  const listed = (): readonly EnvironmentThreadShell[] => registry.get(atoms.liveNavigationThreadShellsAtom);
  const loose = new Set([...(extra.a ?? []).map((t) => `${A}:${t.id}`), ...(extra.b ?? []).map((t) => `${B}:${t.id}`)]);
  const state = { rows: atoms, server: { configValueAtom: () => none } } as never;
  return {
    family: () => readFamily({ registry, state, paired: (env) => env === A || env === B }),
    registry, atoms, listed,
    under: () => registry.get(atoms.delegatedUnderParentAtom),
    set: (id: EnvironmentId, threads: readonly Shell[]) => registry.set(snapshots.get(id)! as never, { ...v2ShellSnapshot, threads } as never),
    /** As `T3Client.#allRows` calls it. */
    rows: () => {
      const { threads, delegatedUnderParent } = withoutFamilies({
        threads: listed(), all: registry.get(atoms.threadShellsAtom), delegatedUnderParent: registry.get(atoms.delegatedUnderParentAtom),
        hidden: registry.get(atoms.hiddenThreadKeysAtom), held: (env, id) => !loose.has(`${env}:${id}`),
      });
      const icons = threadGroupIcons(threads);
      return mapRows({
        threads, delegatedUnderParent, projectName: () => "Project",
        groupIcon: (g) => (icons.get(g) as { name?: string } | undefined)?.name, preview: () => undefined,
        children: (t) => registry.get(atoms.childThreadInputsAtom({ environmentId: t.environmentId, threadId: t.id })),
      }, new Date(NOW));
    },
  };
}
