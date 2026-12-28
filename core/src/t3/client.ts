/** The backend on T3's client-runtime: reads T3's state when asked, and tells the session when to ask. */
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import { request } from "@t3tools/client-runtime/rpc";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { type EnvironmentThreadShell, scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { threadGroupIcons } from "@t3tools/client-runtime/state/thread-groups";
import { ThreadHistoryController, ThreadSnapshotLoader, threadErrorText, unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import type { AssetResource } from "@t3tools/contracts/assets";
import { sessionGrantsScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread, ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2PromptSuggestion, type OrchestrationV2GetThreadProjectionInput, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PreviewListResult } from "@t3tools/contracts/preview";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { QrCode } from "@t3tools/shared/qrCode";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { join } from "node:path";
import { type Ack, Acts, type Allowed, type Hands, Refusal, type Sent, type Step } from "../acts.ts";
import { AssetError, AssetFiles, type Source } from "../assets.ts";
import type { Agents, Backend, Changes, Detail, Diff, Lineage, Notice, Pairing, Project, PullState, Row, Rows, Tail, ThreadView, WakeReason } from "../backend.ts";
import { readPatches } from "../diff.ts";
import { fitAsk } from "../fit.ts";
import { type Log, nameOf } from "../log.ts";
import { type Child, mapAsks, mapWorkflowQuestion, type Reach } from "../map/ask.ts";
import { mapEnv } from "../map/env.ts";
import { withoutFamilies } from "../map/held.ts";
import { mapChecks, mapNotes, pullsOf } from "../map/pull.ts";
import { bodyOf, distinct, mapItem, short } from "../map/item.ts";
import { mapRows, type RowInput } from "../map/row.ts";
import { findThreads } from "../map/find.ts";
import { mapTab, placeByTime } from "../map/tab.ts";
import type { Source as Origin } from "../map/tree.ts";
import { Previews, summarise } from "../preview.ts";
import { type Ask, type Do, type Env, type Item, LIMITS, type Model } from "../protocol.ts";
import { Tailnet } from "../tailnet.ts";
import { shortId } from "../text.ts";
import { Watching } from "../watch.ts";
import { commandOf, launchOf, look, prepare, restingShell, sentOf, type Shell, threadOps } from "./act.ts";
import { type FamilyContext, OpenFamily } from "./family.ts";
import { Signals } from "./host.ts";
import { limits, named, offered, usual } from "./models.ts";
import { FILES, OPERATE, pair, PairingError } from "./pairing.ts";
import { createState, type State } from "./state.ts";
import { sendPicture } from "./picture.ts";
import { accessOf, captureTab, watchTab } from "./tab.ts";
import { Unknowns } from "./wire.ts";

const keyOf = (env: string, id: string): string => JSON.stringify([env, id]);
/** Snoozed threads return and T3's sections change with the clock alone. */
const CLOCK_MS = 15_000;
/** Cards that get their last words read. */
const PREVIEWED = 40;
/** Threads under an open one whose requests are read in full. The others are only named. */
const CHILDREN = 8;
/** A machine that takes longer to search is named as missing. */
const FIND_MS = 10_000;

type ThreadGroupIcon = ReturnType<typeof threadGroupIcons> extends Map<string, infer I> ? I : never;
type Services = State["runtime"] extends Atom.AtomRuntime<infer R, infer _E> ? R : never;
type Resource = AssetResource | { _tag: "tab"; thread: string; tab: string };

/** Why nothing may be sent somewhere. */
interface Hindrance { why: "not_allowed" | "offline" | "scope"; why_text: string }

interface Machine {
  stops: (() => void)[];
  online: boolean;
  seenMs: number | undefined;
  assets: Map<string, Resource>;
}

interface OpenThread {
  stops: (() => void)[];
  /** Subscriptions to threads under this one that wait for a person. */
  children: Map<string, () => void>;
  tabs: PreviewListResult | null;
  suggestion: OrchestrationV2PromptSuggestion;
  /** First sight of each tab, which is its place in the timeline from then on. */
  tabTimes: Map<string, number>;
  /** Items by the T3 row they came from, so that an unchanged row gives the same objects. */
  made: WeakMap<OrchestrationV2ProjectedTurnItem, Item[]>;
  view: ThreadView | null;
  family: OpenFamily | null;
}

export interface ClientOptions {
  dir: string;
  label: string;
  log: Log;
  /** Which threads may be sent to, from the start option --act. */
  allowed: Allowed;
  /** Show the threads of the project with this name and nothing else, and no machine's name: for showing the app to others. */
  only?: string | undefined;
  /** Where Tailscale lies, if it is installed (tools/tailscale.sh). */
  tailscale: string | undefined;
}

export class T3Client implements Backend {
  #o: ClientOptions;
  #signals = new Signals();
  #tailnet: Tailnet;
  #news: Notice[] = [];
  #unknowns = new Unknowns(() => { for (const [key, open] of this.#open) this.#viewChanged(key, open); });
  #registry = AtomRegistry.make();
  #state: State;
  #services!: Context.Context<Services>;
  #files: AssetFiles;
  #watching: Watching;
  #previews: Previews;
  #changes: Changes | null = null;
  #machines = new Map<string, Machine>();
  #open = new Map<string, OpenThread>();
  #rows: Map<string, Row[]> | null = null;
  #family: FamilyContext;
  #sentIds = new WeakMap<object, ReadonlySet<string>>();
  #pairing: { u: string; stop: AbortController } | null = null;
  #finding: AbortController | null = null;
  #clock: NodeJS.Timeout;
  #acts!: Acts;

  private constructor(o: ClientOptions) {
    this.#o = o;
    this.#tailnet = new Tailnet({
      dir: o.tailscale ?? "/nonexistent", name: "steam-frame", log: o.log,
      changed: (status) => {
        this.#changes?.tailnet();
        // Machines behind it are tried at once, not after T3's next pause.
        if (status.state === "on") this.#signals.wake("network");
      },
    });
    this.#state = createState({
      ...o, signals: this.#signals, unknowns: this.#unknowns, tailnet: this.#tailnet,
      loginsLost: () => {
        o.log("logins: damaged, set aside");
        this.#news.push({ level: "error", what: "logins_lost", text: "The saved logins were damaged and are set aside. Pair your machines again" });
      },
    });
    this.#family = {
      registry: this.#registry, state: this.#state, paired: (env) => this.#machines.has(env), connected: (env) => this.#connection(env).phase === "connected",
      listed: (env, thread) => (this.#allRows().get(env) ?? []).slice(0, LIMITS.threads).some((r) => r.id === thread), rowInput: () => this.#rowInput(),
      hindrance: (env, source) => this.#hindranceOf(env, source)?.why, rights: (env, source, shell) => this.#rights(env, source, shell),
    };
    this.#files = new AssetFiles(join(o.dir, "files"), (a) => this.#changes?.asset(a), o.log, {}, this.#tailnet.fetch);
    this.#watching = new Watching(join(o.dir, "frames"), (f) => this.#changes?.frame(f), o.log);
    this.#previews = new Previews((key) => this.#lastWords(key), () => this.#rowsChanged());
    this.#clock = setInterval(() => this.#rowsChanged(), CLOCK_MS);
  }

  /** Resolves when the saved machines are known. It does not wait for any of them to answer. */
  static async start(o: ClientOptions): Promise<T3Client> {
    const client = new T3Client(o);
    const { runtime, catalog, rows } = client.#state;
    client.#registry.mount(runtime);
    client.#services = await Effect.runPromise(AtomRegistry.getResult(client.#registry, runtime));
    await new Promise<void>((ready) => {
      client.#registry.subscribe(catalog.catalogValueAtom, (c) => {
        client.#follow([...c.entries.keys()]);
        if (c.isReady) ready();
      }, { immediate: true });
    });
    for (const atom of [rows.liveNavigationThreadShellsAtom, rows.hiddenThreadKeysAtom, rows.delegatedUnderParentAtom]) {
      client.#registry.subscribe(atom as Atom.Atom<unknown>, () => client.#rowsChanged());
    }
    client.#rowsChanged();
    client.#acts = new Acts(o.dir, client.#hands(), (ack) => client.#changes?.ack(ack), o.log);
    return client;
  }

  /** Ends every connection and deletes the fetched files. */
  stop(): void {
    this.#acts.close();
    clearInterval(this.#clock);
    this.#pairing?.stop.abort();
    this.#finding?.abort();
    this.#signals.close();
    this.#tailnet.close();
    this.#files.close();
    this.#watching.close();
    this.#registry.dispose();
  }

  listen(changes: Changes | null): void {
    this.#changes = changes;
  }

  news(): readonly Notice[] {
    return this.#news;
  }

  #run<A, E>(effect: Effect.Effect<A, E, Services>, signal?: AbortSignal): Promise<A> {
    return Effect.runPromise(Effect.provideContext(effect, this.#services), signal === undefined ? {} : { signal });
  }

  #in<A, E, R>(env: string, effect: Effect.Effect<A, E, R>) {
    return EnvironmentRegistry.EnvironmentRegistry.pipe(Effect.flatMap((registry) => registry.run(EnvironmentId.make(env), effect)));
  }

  // ----------------------------------------------------------------------------------------------------------- machines

  /** Keeps one set of subscriptions per saved machine. */
  #follow(ids: readonly EnvironmentId[]): void {
    const { catalog, older, session, server, shell } = this.#state;
    for (const [id, machine] of this.#machines) {
      if (ids.includes(id as EnvironmentId)) continue;
      for (const stop of machine.stops) stop();
      this.#machines.delete(id);
      this.#files.forget(id);
      this.#watching.stop(id);
    }
    for (const id of ids) {
      if (this.#machines.has(id)) continue;
      const machine: Machine = { stops: [], online: false, seenMs: undefined, assets: new Map() };
      this.#machines.set(id, machine);
      const watch = (atom: Atom.Atom<unknown>, changed: () => void): void => void machine.stops.push(this.#registry.subscribe(atom, changed, { immediate: true }));
      watch(catalog.stateAtom(id), () => {
        const online = this.#connection(id).phase === "connected";
        if (online) machine.seenMs = Date.now();
        // Every row says what may be sent, which is nothing while the machine is away.
        if (online !== machine.online) this.#rowsChanged();
        if (online && !machine.online) this.#acts?.wake();
        machine.online = online;
        this.#changes?.envs();
        this.#changes?.asks(id);
        // Whether a request could be answered depends on the connection.
        for (const [key, open] of this.#open) if ((JSON.parse(key) as string[])[0] === id) this.#viewChanged(key, open);
        this.#familiesChanged();
      });
      watch(server.configValueAtom(id), () => (this.#changes?.envs(), this.#rowsChanged()));
      watch(older.olderSettledAtom(id), () => this.#changes?.envs());
      watch(session.sessionStateAtom(id), () => this.#rowsChanged());
      watch(server.workflowsLive({ environmentId: id, input: {} }), () => this.#changes?.asks(id));
      watch(shell.statusAtom(id), () => {
        this.#changes?.envs();
        this.#rowsChanged();
      });
    }
    this.#changes?.envs();
  }

  #connection(env: string) {
    return AsyncResult.getOrElse(this.#registry.get(this.#state.catalog.stateAtom(EnvironmentId.make(env))), () => ({
      desired: true, network: "unknown" as const, phase: "available" as const, stage: null, attempt: 0, generation: 0, lastFailure: null, retryAt: null, refusedRouteIds: [],
    }));
  }

  envs(): Env[] {
    const { catalog, server, rows } = this.#state;
    const hidden = [...this.#registry.get(rows.hiddenThreadKeysAtom)].map(parseThreadKey).filter((r) => this.#sent(r.environmentId)?.has(r.threadId));
    return [...this.#registry.get(catalog.catalogValueAtom).entries].map(([id, entry]) => {
      const profile = Option.getOrNull(entry.profile);
      const mapped = mapEnv({
        id, label: entry.target.label, baseUrl: profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : undefined,
        state: this.#connection(id), descriptor: this.#registry.get(server.configValueAtom(id))?.environment, live: this.#sync(id) === "live",
        seenMs: this.#machines.get(id)?.seenMs, scopes: this.#scopes(id),
        hidden: hidden.filter((r) => r.environmentId === id).length, overLimit: Math.max(0, (this.#allRows().get(id)?.length ?? 0) - LIMITS.threads) + this.#olderSettled(id),
      });
      const env = this.#o.only === undefined ? mapped : { ...mapped, name: "My computer", hidden: 0, over_limit: 0 };
      const near = this.#o.only === undefined ? limits(this.#config(id), Date.now()) : [];
      if (near.length > 0) env.limits = near;
      if (!this.acts) return env;
      const why = this.#hindrance(id, this.#o.allowed.launch);
      return { ...env, ...(why === null ? { can: ["launch"] } : { can: [], ...why }) };
    });
  }

  #scopes(env: string): readonly string[] | undefined {
    const session = this.#session(env);
    return session?.permissions ?? session?.scopes;
  }
  #session(env: string) {
    return AsyncResult.getOrElse(this.#registry.get(this.#state.session.sessionStateAtom(EnvironmentId.make(env))), () => null);
  }
  /** Known not to read files. An older T3 has no such right and lets every reader do it; T3's own rule knows that. */
  #noFiles(env: string): boolean {
    const session = this.#session(env);
    return session !== null && !sessionGrantsScope(session, FILES);
  }

  /** Why nothing may be sent there now, or null. */
  #hindrance(env: string, allowed: boolean): Hindrance | null {
    if (!allowed) return { why: "not_allowed", why_text: "This headset was started without the right to send here" };
    const scopes = this.#scopes(env);
    if (scopes !== undefined && !scopes.includes(OPERATE)) return { why: "scope", why_text: "This login may only read. Pair again with a link that allows sending" };
    // Rows from before a break may be about something that has changed. The rights are asked for at every connection.
    return scopes === undefined || this.#sync(env) !== "live" ? { why: "offline", why_text: "This machine is away" } : null;
  }

  /** The same for a thread. Nobody can write to an agent of the provider's: its session is not T3's. */
  #hindranceOf(env: string, thread: Origin): Hindrance | null {
    if (isProviderNativeSubagentThread(thread)) return { why: "not_allowed", why_text: "The provider made this agent, and takes no words for it" };
    return this.#hindrance(env, this.#o.allowed.thread(env, thread.id));
  }

  /** What a row says about acting. Nothing while that is off. */
  #rights(env: string, thread: Origin, shell: Shell): Partial<Row> {
    if (!this.acts) return {};
    const why = this.#hindranceOf(env, thread);
    return { access: shell.runtimeMode, plan_mode: shell.interactionMode === "plan", ...(why === null ? { can: threadOps(shell).filter((op) => op !== "aside" || (this.#o.allowed.launch && thread.lineage.sideChat !== true)) } : { can: [], ...why }) };
  }

  #reach(env: string, thread: Origin): Reach {
    if (!this.acts) return "off";
    const why = this.#hindranceOf(env, thread)?.why;
    return why === undefined || why === "offline" ? "yes" : why;
  }

  /** Settled threads that T3 only counts, because its list has the newest ones. */
  #olderSettled(environmentId: EnvironmentId): number {
    return unloadedOlderSettledCount({
      olderSettled: (id) => this.#registry.get(this.#state.older.olderSettledAtom(id)), scopes: [{ environmentId, projectIds: null }],
      threads: this.#sentThreads(environmentId).map((source) => ({ environmentId, source })),
    });
  }

  retry(env: string | undefined): void {
    for (const id of env === undefined ? this.#machines.keys() : [env]) this.#quietly("retry", EnvironmentRegistry.EnvironmentRegistry.pipe(Effect.flatMap((r) => r.retryNow(EnvironmentId.make(id)))));
  }

  wake(why: WakeReason): void {
    this.#signals.wake(why);
  }

  tailnet(): Tail {
    const { url, ...rest } = this.#tailnet.status;
    return url === undefined ? rest : { ...rest, url, qr: qrRows(url) };
  }

  setTailnet(on: boolean): void {
    this.#tailnet.set(on);
  }

  #quietly<E>(what: string, effect: Effect.Effect<unknown, E, Services>): void {
    void this.#run(effect).catch((e: unknown) => this.#o.log(`${what}: ${nameOf(e)}`));
  }

  async forget(env: string): Promise<void> {
    const id = EnvironmentId.make(env);
    if (!this.#machines.has(env)) return;
    await this.#run(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        // T3 removes the login and the cache with the machine.
        Effect.flatMap((registry) => registry.remove(id)),
        // It also notes the id, to keep T3 Connect from bringing the machine back. Without T3 Connect that is a leftover.
        Effect.andThen(Persistence.ConnectionRegistrationStore),
        Effect.flatMap((store) => store.forgetRemoved),
      ),
    );
    // The atom that lists the machines follows a moment later.
    this.#follow([...this.#machines.keys()].filter((x) => x !== env) as EnvironmentId[]);
    for (let i = 0; i < 100 && this.#registry.get(this.#state.catalog.catalogValueAtom).entries.has(id); i++) await new Promise((r) => setTimeout(r, 10));
    this.#o.log("machine: forgotten");
  }

  pair(u: string, url: string): void {
    const tell = (step: Pairing["step"], more: Partial<Pairing> = {}): void => this.#changes?.pairing({ u, step, ...more });
    if (this.#pairing !== null) return tell("failed", { reason: "busy", text: "Another pairing is still running" });
    const current = { u, stop: new AbortController() };
    this.#pairing = current;
    let done = false;
    void this.#run(
      pair({
        url,
        acts: this.acts,
        // A login that lacks a right this headset can use is replaced.
        alreadyPaired: (env) => this.#machines.has(env) && this.#connection(env).phase !== "blocked" && !(this.acts && this.#scopes(env)?.includes(OPERATE) === false) && !this.#noFiles(env),
        tailnet: this.#tailnet.status.state,
        step: (step, more = {}) => {
          done ||= step === "done";
          tell(step, { ...more, ...(more.name === undefined ? {} : { name: short(more.name) }) });
        },
      }),
      current.stop.signal,
    )
      .catch((e: unknown) => {
        if (done) return;
        const cancelled = current.stop.signal.aborted;
        const failure = cancelled ? new PairingError("cancelled", "Pairing was cancelled") : e instanceof PairingError ? e : new PairingError("other", "Pairing did not work");
        tell("failed", { reason: failure.reason, text: failure.text });
        if (failure.reason === "other") this.#o.log(`pairing: ${nameOf(e)}`);
      })
      .finally(() => {
        this.#pairing = null;
        this.#o.log(`pairing: ${done ? "done" : "failed"}`);
        this.#changes?.envs();
      });
  }

  cancelPairing(u: string): void {
    if (this.#pairing?.u === u) this.#pairing.stop.abort();
  }

  // --------------------------------------------------------------------------------------------------------------- rows

  #sync(env: string): Rows["sync"] {
    const status: string = this.#registry.get(this.#state.shell.statusAtom(EnvironmentId.make(env)));
    if (status === "live") return this.#connection(env).phase === "connected" ? "live" : "cached";
    return this.#registry.get(this.#state.snapshotAtom(EnvironmentId.make(env))) === null ? "loading" : "cached";
  }

  rows(env: string): Rows {
    return { sync: this.#sync(env), items: this.#allRows().get(env) ?? [] };
  }

  asks(env: string): Ask[] {
    if (!this.#machines.has(env) || this.#o.only !== undefined) return [];
    const workflows = AsyncResult.getOrElse(this.#registry.get(this.#state.server.workflowsLive({ environmentId: EnvironmentId.make(env), input: {} })), () => null);
    return (workflows?.questions ?? []).map((q) => mapWorkflowQuestion(q, this.#connection(env).phase === "connected", this.acts ? "yes" : "off"));
  }

  #rowsChanged(): void {
    this.#rows = null;
    for (const env of this.#machines.keys()) this.#changes?.rows(env);
    this.#changes?.envs();
    for (const [key, open] of this.#open) this.#viewChanged(key, open);
    this.#familiesChanged();
    queueMicrotask(() => this.#lookForPreviews());
  }

  /** What the machine's list has by itself, without the families that are looked at. */
  #sentThreads(env: EnvironmentId) {
    return Option.getOrNull(this.#registry.get(this.#state.shell.stateValueAtom(env)).snapshot)?.threads ?? [];
  }

  #sent(env: string): ReadonlySet<string> | undefined {
    if (!this.#machines.has(env)) return undefined;
    const threads = this.#sentThreads(EnvironmentId.make(env));
    const known = this.#sentIds.get(threads);
    if (known !== undefined) return known;
    const ids = new Set<string>(threads.map((t) => t.id));
    this.#sentIds.set(threads, ids);
    return ids;
  }

  #allRows(): Map<string, Row[]> {
    if (this.#rows !== null) return this.#rows;
    const input = this.#rowInput();
    this.#rows = mapRows(input, new Date());
    if (this.acts) {
      const shells = new Map(input.threads.map((t) => [keyOf(t.environmentId, t.id), t]));
      for (const [env, list] of this.#rows) for (const row of list) {
        const shell = shells.get(keyOf(env, row.id))!;
        Object.assign(row, this.#rights(env, shell.source, shell));
      }
    }
    return this.#rows;
  }

  #rowInput(): RowInput {
    const { rows, snapshotAtom } = this.#state;
    const held = (env: string, thread: string): boolean => this.#sent(env)?.has(thread) === true;
    const { threads: listed, delegatedUnderParent } = withoutFamilies({
      threads: this.#registry.get(rows.liveNavigationThreadShellsAtom), all: this.#registry.get(rows.threadShellsAtom),
      delegatedUnderParent: this.#registry.get(rows.delegatedUnderParentAtom), hidden: this.#registry.get(rows.hiddenThreadKeysAtom), held,
    });
    const projectName = (env: string, project: string) => this.#registry.get(snapshotAtom(EnvironmentId.make(env)))?.projects.find((p) => p.id === project)?.title;
    const { only } = this.#o;
    const threads = only === undefined ? listed : listed.filter((t) => projectName(t.environmentId, t.projectId) === only);
    const icons = threadGroupIcons(threads);
    return {
      threads, delegatedUnderParent, projectName,
      groupIcon: (group) => iconName(icons.get(group)),
      children: (t) => this.#registry.get(rows.childThreadInputsAtom({ environmentId: t.environmentId, threadId: t.id })),
      named: (env, model) => named(this.#config(env), model),
      preview: (env, thread) => this.#previews.get(keyOf(env, thread)),
    };
  }

  #lookForPreviews(): void {
    const listed = [...this.#allRows()].flatMap(([env, rows]) =>
      rows.filter((r) => r.section !== "settled").slice(0, PREVIEWED).map((r) => ({ key: keyOf(env, r.id), version: String(r.updated_ms), working: r.run !== undefined, away: this.#sync(env) !== "live" })),
    );
    if (listed.length > 0) this.#previews.look(listed, Date.now());
  }

  async #lastWords(key: string): Promise<string> {
    const [env, thread] = JSON.parse(key) as [string, string];
    const prepared = this.#registry.get(this.#state.session.preparedConnectionValueAtom(EnvironmentId.make(env)));
    if (Option.isNone(prepared)) throw new Error("offline");
    const loaded = await this.#run(ThreadSnapshotLoader.pipe(Effect.flatMap((loader) => loader.load(prepared.value, ThreadId.make(thread)))));
    if (loaded._tag !== "present") throw new Error("not loaded");
    const { visibleTurnItems } = loaded.snapshot.projection;
    const last = visibleTurnItems.findLast(({ item }) => item.type === "assistant_message" && item.text.trim() !== "");
    return last?.item.type === "assistant_message" ? summarise(last.item.text) : "";
  }

  // ------------------------------------------------------------------------------------------------------------ threads

  open(env: string, thread: string): void {
    const key = keyOf(env, thread);
    this.close(env, thread);
    const open: OpenThread = { stops: [], children: new Map(), tabs: null, suggestion: null, tabTimes: new Map(), made: new WeakMap(), view: null, family: null };
    this.#open.set(key, open);
    if (!this.#machines.has(env)) return;
    const id = EnvironmentId.make(env);
    const { threads, previews } = this.#state;
    const changed = (): void => this.#viewChanged(key, open);
    open.stops.push(this.#registry.subscribe(threads.stateAtom(id, ThreadId.make(thread)), changed, { immediate: true }));
    open.family = new OpenFamily(this.#family, env, thread, () => this.#changes?.family(env, thread));
    this.#changes?.family(env, thread);
    const list = previews.list({ environmentId: id, input: { threadId: ThreadId.make(thread) } });
    open.stops.push(
      this.#registry.subscribe(list, (result) => {
        open.tabs = AsyncResult.getOrElse(result, () => null);
        for (const tab of open.tabs?.sessions ?? []) if (!open.tabTimes.has(tab.tabId)) open.tabTimes.set(tab.tabId, Date.parse(tab.updatedAt) || Date.now());
        changed();
      }, { immediate: true }),
      this.#registry.subscribe(previews.events({ environmentId: id, input: {} }), (result) => {
        const event = AsyncResult.getOrElse(result, () => null);
        if (event !== null && event.threadId === thread) this.#registry.refresh(list);
      }),
    );
    // Off unless its owner turned it on in T3.
    if (this.#registry.get(this.#state.server.configValueAtom(id))?.settings.promptSuggestionsEnabled !== true) return;
    open.stops.push(this.#registry.subscribe(this.#state.promptSuggestion({ environmentId: id, input: { threadId: ThreadId.make(thread) } }), (result) => {
      open.suggestion = AsyncResult.getOrElse(result, () => null);
      changed();
    }, { immediate: true }));
  }

  close(env: string, thread: string): void {
    const key = keyOf(env, thread);
    const open = this.#open.get(key);
    if (open === undefined) return;
    this.#open.delete(key);
    // Ending the subscription is what tells T3 that nobody looks at the thread any more.
    for (const stop of [...open.stops, ...open.children.values()]) stop();
    open.family?.close();
  }

  lineage(env: string, thread: string): Lineage | undefined {
    return this.#open.get(keyOf(env, thread))?.family?.lineage();
  }

  look(env: string, thread: string, on: boolean): void {
    this.#open.get(keyOf(env, thread))?.family?.look(on);
    this.#changes?.family(env, thread);
  }

  agents(env: string, thread: string): Agents | undefined {
    const open = this.#open.get(keyOf(env, thread));
    // A machine that is not known has no family to look at.
    if (open !== undefined && open.family === null) return { state: "failed", items: [], text: "This machine is not paired" };
    return open?.family?.agents();
  }

  #familiesChanged(): void {
    for (const key of this.#open.keys()) this.#changes?.family(...(JSON.parse(key) as [string, string]));
  }

  #viewChanged(key: string, open: OpenThread): void {
    open.view = null;
    const [env, thread] = JSON.parse(key) as [string, string];
    if (this.#open.get(key) === open) this.#changes?.view(env, thread);
  }

  view(env: string, thread: string): ThreadView | undefined {
    const open = this.#open.get(keyOf(env, thread));
    if (open === undefined) return undefined;
    return (open.view ??= this.#read(env, thread, open));
  }

  /** What T3 last said about a thread that is open, or is under an open one. */
  #thread(env: string, thread: string) {
    return AsyncResult.getOrElse(this.#registry.get(this.#state.threads.stateAtom(EnvironmentId.make(env), ThreadId.make(thread))), () => null);
  }

  #read(env: string, thread: string, open: OpenThread): ThreadView {
    const nothing = { hasOlder: false, items: [], asks: [] };
    if (!this.#machines.has(env)) return { ...nothing, state: "failed", text: "This machine is not paired" };
    const state = this.#thread(env, thread);
    if (state === null || state.status === "deleted") return { ...nothing, state: state === null ? "loading" : "gone" };
    const projection = Option.getOrNull(state.data);
    const error = Option.getOrNull(state.error);
    if (projection === null) return { ...nothing, state: error === null ? "loading" : "failed", ...(error === null ? {} : { text: short(threadErrorText(error)) }) };

    const online = this.#connection(env).phase === "connected";
    const items = distinct(projection.visibleTurnItems.flatMap((row) => this.#items(env, open, row)));
    const tabs = (open.tabs?.sessions ?? []).map((session) => {
      const ref = shortId(`tab/${thread}/${session.tabId}`);
      // A tab in somebody's desktop app can only be seen there.
      const here = session.runtime === "server" || session.headless === true;
      if (here) this.#machines.get(env)!.assets.set(ref, { _tag: "tab", thread, tab: session.tabId });
      return mapTab({ session, firstSeenMs: open.tabTimes.get(session.tabId) ?? 0, ...(here ? { ref } : {}) });
    });
    const next = offeredPromptSuggestion(open.suggestion, this.#shell(env, thread)?.latestRun, projection.runs)?.text;
    return {
      ...(next && online ? { next } : {}),
      state: state.status === "live" && online ? "live" : online && state.status === "synchronizing" && items.length === 0 ? "loading" : "cached",
      hasOlder: state.history.hasMoreHistory,
      items: placeByTime(items, [...tabs, ...this.#unknownItems(env, thread, projection.runs)]),
      asks: mapAsks({ projection, shell: this.#shell(env, thread), online, reach: this.#reach(env, projection.thread), children: this.#children(env, thread, open) }),
      ...(error === null ? {} : { text: short(threadErrorText(error)) }),
    };
  }

  /** Entries that T3's decoder removed, except those of turns that were rolled back. */
  #unknownItems(env: string, thread: string, runs: readonly { id: string; status: string }[]): Item[] {
    const profile = Option.getOrNull(this.#registry.get(this.#state.catalog.catalogValueAtom).entries.get(EnvironmentId.make(env))?.profile ?? Option.none());
    if (profile?._tag !== "BearerConnectionProfile") return [];
    const undone = new Set(runs.filter((r) => r.status === "rolled_back").map((r) => shortId(r.id)));
    return this.#unknowns.of(new URL(profile.httpBaseUrl).host, thread).filter((i) => i.turn === undefined || !undone.has(i.turn));
  }

  /** What subagents and side chats of an open thread wait for. T3's own clients subscribe to them for the same purpose. */
  #children(env: string, thread: string, open: OpenThread): Child[] {
    const { rows, threads } = this.#state;
    const waiting = this.#registry.get(rows.childThreadInputsAtom({ environmentId: EnvironmentId.make(env), threadId: ThreadId.make(thread) }));
    const read = new Map(waiting.slice(0, CHILDREN).map((c) => [keyOf(c.environmentId, c.id), threads.stateAtom(c.environmentId, c.id)]));
    for (const [key, stop] of open.children) if (!read.has(key)) (stop(), open.children.delete(key));
    for (const [key, atom] of read) if (!open.children.has(key)) open.children.set(key, this.#registry.subscribe(atom, () => this.#viewChanged(keyOf(env, thread), open)));
    return waiting.map((shell) => {
      const state = read.has(keyOf(shell.environmentId, shell.id)) ? this.#thread(shell.environmentId, shell.id) : null;
      const at = shell.environmentId;
      const why = this.acts ? this.#hindrance(at, this.#o.allowed.thread(at, shell.id))?.why : "off";
      return {
        shell, projection: state === null ? null : Option.getOrNull(state.data), online: this.#connection(at).phase === "connected", reach: why === undefined || why === "offline" ? "yes" : why,
        ...(at === env ? {} : { env: at }),
      };
    });
  }

  #items(env: string, open: OpenThread, row: OrchestrationV2ProjectedTurnItem): Item[] {
    const made = open.made.get(row);
    if (made !== undefined) return made;
    const items = this.#map(env, row);
    open.made.set(row, items);
    return items;
  }

  #map(env: string, row: OrchestrationV2ProjectedTurnItem): Item[] {
    return mapItem(row, {
      asset: (ref, resource) => void this.#machines.get(env)?.assets.set(ref, resource),
      titleOf: (thread, at = env) => this.#shell(at, thread)?.title, env,
      rootOf: (thread) => {
        const shell = this.#shell(env, thread);
        return shell?.worktreePath ?? this.#registry.get(this.#state.snapshotAtom(EnvironmentId.make(env)))?.projects.find((p) => p.id === shell?.projectId)?.workspaceRoot;
      },
    });
  }

  /** The row of any thread, listed or not: subagents and side chats can be opened too. */
  #shell(env: string, thread: string): EnvironmentThreadShell | undefined {
    return this.#registry.get(this.#state.rows.threadShellAtom({ environmentId: EnvironmentId.make(env), threadId: ThreadId.make(thread) })) ?? undefined;
  }

  async older(env: string, thread: string): Promise<void> {
    if (this.#thread(env, thread)?.history.hasMoreHistory !== true) return;
    const result = await this.#run(
      ThreadHistoryController.ThreadHistoryController.pipe(Effect.flatMap((history) => history.loadEarlier(EnvironmentId.make(env), ThreadId.make(thread)))),
    );
    if (result._tag === "error") this.#changes?.notice({ level: "warning", env, what: "older", text: "Older entries could not be loaded" });
  }

  async detail(env: string, thread: string, item: string): Promise<Detail> {
    const row = Option.getOrNull(this.#thread(env, thread)?.data ?? Option.none())?.visibleTurnItems.find((r) => shortId(r.item.id) === item);
    if (row === undefined) return { ok: false, reason: "This entry has no more text" };
    const fetched = await this.#run(
      this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.getTurnItem, { threadId: row.sourceThreadId, itemId: row.sourceItemId })).pipe(Effect.option),
    );
    const full = Option.isSome(fetched) ? fetched.value.item : null;
    // A result that was held back may have pictures, which now get their own items.
    const open = this.#open.get(keyOf(env, thread));
    if (full !== null && full.type === "dynamic_tool" && open !== undefined) {
      open.made.set(row, this.#map(env, { ...row, item: full }));
      this.#viewChanged(keyOf(env, thread), open);
    }
    const text = bodyOf(full ?? row.item);
    if (text !== "") return { ok: true, text };
    return { ok: false, reason: Option.isSome(fetched) ? "This entry has no more text" : "T3 did not answer" };
  }

  async diff(env: string, thread: string, item: string | undefined): Promise<Diff> {
    const projection = Option.getOrNull(this.#thread(env, thread)?.data ?? Option.none());
    if (projection === null) return { ok: false, reason: "This thread is not loaded yet" };
    const threadId = ThreadId.make(thread);
    // T3 counts a thread's turns by the checkpoints it made at their ends.
    const turns = projection.checkpoints.filter((c) => c.status === "ready" || c.status === "missing");
    let to = Math.max(0, ...turns.map((c) => c.appRunOrdinal ?? 0));
    let from = 0;
    if (item !== undefined) {
      const made = projection.visibleTurnItems.find((r) => shortId(r.item.id) === item)?.item;
      to = (made?.type === "checkpoint" ? turns.find((c) => c.id === made.checkpointId)?.appRunOrdinal : null) ?? 0;
      from = to - 1;
    }
    if (to === 0) return { ok: false, reason: item === undefined ? "T3 has no record of what this thread changed" : "T3 no longer has these changes" };
    // As in T3's own clients, the first turn is asked for as the whole thread. White space counts here: in Python it is code.
    const ask = { threadId, toTurnCount: to, ignoreWhitespace: false };
    const got = from === 0
      ? await this.#run(this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff, ask)).pipe(Effect.option))
      : await this.#run(this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.getTurnDiff, { ...ask, fromTurnCount: from })).pipe(Effect.option));
    if (Option.isNone(got)) return { ok: false, reason: "T3 could not make this comparison" };
    const { diff, repositories } = got.value;
    return { ok: true, ...readPatches(repositories?.length ? repositories.map((r) => ({ under: r.relativePath, text: r.diff })) : [{ text: diff }]) };
  }

  async pull(env: string, thread: string, repo: string, number: number): Promise<PullState> {
    const shell = this.#shell(env, thread);
    const link = pullsOf(shell?.pullRequests).find((l) => l.number === number && short(l.repository) === repo);
    if (shell === undefined || link === undefined) return { ok: false, checks: [], notes: [], text: "It no longer belongs to this thread" };
    const ref = { projectId: shell.projectId, host: link.host, repository: link.repository, number };
    const [checks, activity] = await Promise.all([
      this.#run(this.#in(env, request(WS_METHODS.pullRequestsChecks, ref)).pipe(Effect.option)),
      this.#run(this.#in(env, request(WS_METHODS.pullRequestsActivity, ref)).pipe(Effect.option)),
    ]);
    if (Option.isNone(checks) && Option.isNone(activity)) return { ok: false, checks: [], notes: [], text: `T3 could not ask ${link.host}` };
    const missing = Option.isNone(checks) ? "The checks could not be loaded" : Option.isNone(activity) ? "The remarks could not be loaded" : undefined;
    const told = Option.isSome(checks) && checks.value !== null ? mapChecks(checks.value) : { checks: [], passed: 0 };
    const { notes, more } = Option.isSome(activity) ? mapNotes(activity.value) : { notes: [], more: 0 };
    return { ok: true, ...told, notes, ...(more > 0 ? { more } : {}), ...(missing === undefined ? {} : { text: missing }) };
  }

  /** Titles are searched here, also of machines that are away. Each machine searches its own messages, asked once. */
  find(u: string, text: string): void {
    this.#finding?.abort();
    const { signal } = (this.#finding = new AbortController());
    const query = text.replace(/\s+/g, " ").trim().slice(0, LIMITS.findText).trim();
    const matches: EnvironmentThreadSearchMatch[] = [];
    const older: EnvironmentThreadShell[] = [];
    const missed: string[] = [];
    const nameOfMachine = (env: string): string => this.#o.only !== undefined ? "My computer" : short(this.#registry.get(this.#state.catalog.catalogValueAtom).entries.get(EnvironmentId.make(env))?.target.label ?? env);
    let waiting = 0;
    const tell = (): void => {
      if (signal.aborted) return;
      const { rows, snapshotAtom } = this.#state;
      const hidden = this.#registry.get(rows.hiddenThreadKeysAtom);
      const threads = new Map([...older, ...this.#registry.get(rows.threadShellsAtom)].map((t) => [threadKey({ environmentId: t.environmentId, threadId: t.id }), t]));
      const projectName = (env: string, project: string) => this.#registry.get(snapshotAtom(EnvironmentId.make(env)))?.projects.find((p) => p.id === project)?.title;
      const { only } = this.#o;
      const items = findThreads({
        query, matches, projectName,
        threads: [...threads].filter(([key, t]) => !hidden.has(key) && (only === undefined || projectName(t.environmentId, t.projectId) === only)).map(([, t]) => t),
      }, Date.now());
      this.#changes?.found({ u, items, waiting, ...(missed.length > 0 ? { missed: missed.slice(0, LIMITS.envs) } : {}) });
    };
    // T3 looks into messages for words of three letters or more.
    const inMessages = messageSearchTokens(query).long.length > 0;
    for (const env of query.length < 2 || !inMessages ? [] : this.#machines.keys()) {
      if (this.#connection(env).phase !== "connected") {
        missed.push(nameOfMachine(env));
        continue;
      }
      const id = EnvironmentId.make(env);
      const before = this.#registry.get(this.#state.older.olderSettledAtom(id))?.before;
      waiting += 1;
      void this.#run(this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.searchThreads, { query, ...(before === undefined ? {} : { olderSettledBefore: before }) })), AbortSignal.any([signal, AbortSignal.timeout(FIND_MS)]))
        .then((got) => {
          matches.push(...got.matches.map((m) => ({ ...m, environmentId: id })));
          older.push(...(got.threads ?? []).map((t) => scopeThreadShell(id, t)));
        })
        .catch((e: unknown) => {
          if (signal.aborted) return;
          this.#o.log(`find: ${nameOf(e)}`);
          missed.push(nameOfMachine(env));
        })
        .finally(() => {
          waiting -= 1;
          tell();
        });
    }
    tell();
  }

  // ------------------------------------------------------------------------------------------------------------ actions

  get acts(): boolean {
    return this.#o.allowed.on;
  }

  act(d: Do): void {
    this.#acts.take(d);
  }

  query(u: string): Ack {
    return this.#acts.query(u);
  }

  /** The projects last worked in come first. */
  projects(env: string): Project[] {
    if (!this.acts) return [];
    const { projects = [], threads = [] } = this.#registry.get(this.#state.snapshotAtom(EnvironmentId.make(env))) ?? {};
    const used = new Map<string, number>();
    for (const t of threads) used.set(t.projectId, Math.max(used.get(t.projectId) ?? 0, DateTime.toEpochMillis(t.updatedAt)));
    return projects
      .filter((p) => !p.archivedAt && shortId(p.id) === p.id && (this.#o.only === undefined || p.title === this.#o.only))
      .toSorted((a, b) => (used.get(b.id) ?? 0) - (used.get(a.id) ?? 0) || (a.title < b.title ? -1 : 1))
      .map((p) => {
        const config = this.#config(env);
        const model = config && usual(config, p);
        return { id: p.id, title: short(p.title), ...(model ? { provider: shortId(model.instanceId), model: shortId(model.model) } : {}) };
      });
  }

  /** What a thread there can work with, as it was last used. */
  models(env: string): Model[] {
    const config = this.#config(env);
    if (!this.acts || config === null) return [];
    const { projects = [], threads = [] } = this.#registry.get(this.#state.snapshotAtom(EnvironmentId.make(env))) ?? {};
    return offered(config, threads.map((t) => ({ modelSelection: t.modelSelection, at: DateTime.toEpochMillis(t.updatedAt) })), projects.filter((p) => !p.archivedAt));
  }

  #config(env: string) {
    return this.#registry.get(this.#state.server.configValueAtom(EnvironmentId.make(env)));
  }

  #hands(): Hands {
    const { snapshotAtom, server } = this.#state;
    const read = (env: string) => (thread: string, fields: NonNullable<OrchestrationV2GetThreadProjectionInput["fields"]>) =>
      this.#run(this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, { threadId: ThreadId.make(thread), acceptPrunedOffWindowMessages: true, fields })));
    return {
      online: (env) => this.#machines.has(env) && this.#connection(env).phase === "connected",
      // The thread it goes to, which for an agent's request is not the one shown.
      may: (act) => (act.op === "launch" || act.op === "aside" ? this.#o.allowed.launch : this.#o.allowed.thread(act.env, act.mark.thread)),
      prepare: (d) => {
        if (!this.acts) throw new Refusal("read_only", "The app was started for reading only");
        if (!this.#machines.has(d.env)) throw new Refusal("not_allowed", "This machine is not paired");
        const projection = (thread: string, env = d.env) => Option.getOrNull(this.#thread(env, thread)?.data ?? Option.none());
        const [row, held] = d.op === "launch" ? [undefined, null] : [this.#shell(d.env, d.thread), projection(d.thread)];
        const thread = row?.source ?? held?.thread;
        const why = thread === undefined ? this.#hindrance(d.env, d.op === "launch" ? this.#o.allowed.launch : this.#o.allowed.thread(d.env, d.thread)) : this.#hindranceOf(d.env, thread);
        if (why !== null) throw new Refusal(why.why, why.why_text);
        if (d.op === "aside" && !this.#o.allowed.launch) throw new Refusal("not_allowed", "This headset was started without the right to start threads");
        const id = EnvironmentId.make(d.env);
        return prepare(d, {
          // T3 keeps no row of an agent that rests, but it can be open.
          shell: row ?? (held === null ? undefined : restingShell(held)), projection,
          // As it was cut for the interface: a request that does not fit was never shown whole.
          asks: (this.view(d.env, d.thread)?.asks ?? []).map((a) => fitAsk(a, () => {})),
          projects: this.#registry.get(snapshotAtom(id))?.projects ?? [], config: this.#registry.get(server.configValueAtom(id)),
        });
      },
      send: async (env, step, rest) => {
        try {
          if (step.call === "picture") return await this.#sendPicture(env, step, rest);
          if (step.call === "launch") await this.#run(this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.launchThread, launchOf(step))));
          else await this.#run(this.#in(env, request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, commandOf(step))));
          return { is: "ok" };
        } catch (e) {
          return sentOf(e);
        }
      },
      look: (act) => look(act, read(act.env), async (thread) => {
        // T3 answers for a thread that is not there as for a broken database, so its list has to say it.
        const shell = this.#registry.get(this.#state.rows.threadShellAtom({ environmentId: EnvironmentId.make(act.env), threadId: ThreadId.make(thread) }));
        return shell !== null || (await read(act.env)(thread, []).then(() => true, (e: unknown) => isMissing(e) ? false : Promise.reject(e)));
      }),
    };
  }

  // -------------------------------------------------------------------------------------------------------------- files

  fetch(env: string, ref: string): void {
    const resource = this.#machines.get(env)?.assets.get(ref);
    this.#files.fetch(env, ref, () => (resource === undefined ? Promise.reject(new AssetError("gone")) : this.#source(env, resource)));
  }

  watch(env: string, ref: string, on: boolean): void {
    if (!on) return this.#watching.stop(env, ref);
    const tab = this.#machines.get(env)?.assets.get(ref);
    const access = () => {
      const prepared = this.#prepared(env);
      return prepared === null ? Promise.reject(new AssetError("offline")) : this.#run(accessOf(prepared));
    };
    this.#watching.start(env, ref, tab?._tag === "tab" ? watchTab(access, tab.thread, tab.tab) : undefined);
  }

  #sendPicture(env: string, step: Step, rest: readonly Step[]): Promise<Sent> {
    const base = this.#prepared(env)?.httpBaseUrl;
    if (base === undefined) return Promise.resolve({ is: "lost" });
    return sendPicture(step, rest, {
      grant: (input) => this.#run(this.#in(env, request(WS_METHODS.attachmentsCreateUploadUrl, input))),
      whole: (relative) => {
        const url = resolveAssetUrl(base, relative);
        return url !== null && new URL(url).origin === new URL(base).origin ? url : null;
      },
      fetch: this.#tailnet.fetch,
    });
  }

  /** How to reach a machine now, or null while it is away. */
  #prepared(env: string) {
    const prepared = Option.getOrNull(this.#registry.get(this.#state.session.preparedConnectionValueAtom(EnvironmentId.make(env))));
    return this.#connection(env).phase === "connected" ? prepared : null;
  }

  async #source(env: string, resource: Resource): Promise<Source> {
    const prepared = this.#prepared(env);
    if (prepared === null) throw new AssetError("offline");
    // T3 wants a right of its own for files that an agent only named by their path. The link that paired this headset may not have had it.
    if (resource._tag === "media-file" && this.#noFiles(env)) throw new AssetError("scope");
    if (resource._tag === "tab") return { bytes: await this.#run(captureTab(prepared, resource.thread, resource.tab)) };
    const signed = await this.#run(this.#in(env, request(WS_METHODS.assetsCreateUrl, { resource }))).catch((e: unknown) => {
      throw new AssetError(/Authorization|Scope|Forbidden/i.test(nameOf(e)) ? "scope" : /NotFound|Missing/i.test(nameOf(e)) ? "gone" : "other");
    });
    const url = resolveAssetUrl(prepared.httpBaseUrl, signed.relativeUrl);
    if (url === null || new URL(url).origin !== new URL(prepared.httpBaseUrl).origin) throw new AssetError("other");
    return { url, page: resource._tag === "attachment" && resource.mimeType === "text/html" };
  }
}

/** T3 packs the reason into the cause. */
const isMissing = (e: unknown): boolean => /No orchestration projection exists|ThreadNotFound/.test(`${(e as { cause?: { message?: string; name?: string; _tag?: string } }).cause?.message} ${JSON.stringify((e as { cause?: unknown }).cause) ?? ""}`);

function qrRows(text: string): string[] {
  const code = QrCode.encodeText(text, QrCode.Ecc.LOW);
  return Array.from({ length: code.size }, (_, y) => Array.from({ length: code.size }, (_, x) => (code.getModule(x, y) ? "1" : "0")).join(""));
}

/** A drawn icon by its name; an emoji or initials as themselves. */
const iconName = (icon: ThreadGroupIcon | undefined): string | undefined =>
  icon === undefined ? undefined : icon.kind === "lucide" ? icon.name : icon.kind === "emoji" ? icon.emoji : icon.text;
