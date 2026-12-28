/** T3's own state, wired as its mobile app wires it. Everything the core shows is read from these atoms. */
import { createEnvironmentCatalogAtoms } from "@t3tools/client-runtime/state/connections";
import { createEnvironmentPresentationAtoms } from "@t3tools/client-runtime/state/presentation";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/preview";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import { createEnvironmentShellAtoms } from "@t3tools/client-runtime/state/shell";
import {
  createEnvironmentThreadShellAtoms, createEnvironmentThreadStateAtoms, createOlderSettledThreadAtoms, createThreadEnvironmentAtoms, createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import * as Atom from "effect/reactivity/Atom";
import { type HostOptions, layerHost } from "./host.ts";

export function createState(o: HostOptions) {
  const runtime = Atom.runtime(layerHost(o));
  const catalog = createEnvironmentCatalogAtoms(runtime);
  const session = createEnvironmentSessionAtoms(runtime);
  const server = createServerEnvironmentAtoms(runtime, { initialConfigValueAtom: session.initialConfigValueAtom, omitRefreshedProviders: true });
  const presentations = createEnvironmentPresentationAtoms({ catalogValueAtom: catalog.catalogValueAtom, stateAtom: catalog.stateAtom, serverConfigValueAtom: server.configValueAtom });
  const shell = createEnvironmentShellAtoms(runtime);
  const families = createThreadFamilyAtoms(runtime, shell.stateAtom);
  const threadEnvironment = createThreadEnvironmentAtoms(runtime, families.snapshotAtom, shell.commandHistoryAtom);
  const threads = createEnvironmentThreadStateAtoms(runtime);
  const rows = createEnvironmentThreadShellAtoms({
    catalogValueAtom: catalog.catalogValueAtom,
    connectionPhaseAtom: presentations.connectionPhaseAtom,
    snapshotAtom: threadEnvironment.snapshotAtom,
    shellStateAtom: shell.stateValueAtom,
    threadFamilyAtom: families.familyAtom,
    hiddenThreadTagsAtom: server.hiddenThreadTagsAtom,
    threadGroupsEnabledAtom: server.threadGroupsEnabledAtom,
  });
  const previews = createPreviewEnvironmentAtoms(runtime);
  const { promptSuggestion } = createOrchestrationEnvironmentAtoms(runtime).v2;
  const older = createOlderSettledThreadAtoms(runtime, shell.stateAtom);
  return { runtime, older, catalog, session, server, shell, families, threads, rows, snapshotAtom: threadEnvironment.snapshotAtom, previews, promptSuggestion };
}
export type State = ReturnType<typeof createState>;
