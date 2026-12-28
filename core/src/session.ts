/**
 * One interface: what it has been told, and what it still needs. See docs/PROTOCOL.md, sections 2 and 8.
 *
 * There are no queues of state. Changes set a mark; when there is room, the present value is compared with what was sent
 * and the difference is written. A slow reader therefore costs no memory and never sees old values.
 */
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Asset, Backend, Frame, Pairing } from "./backend.ts";
import { agentLines, lineageLine, type SentAgents } from "./family.ts";
import { fitAsk, fitItem, isShowableEnv, parts, pickAsks, showable, showableRow } from "./fit.ts";
import { type Ask, encodeLine, type FromCore, type FromUi, type Item, LIMITS, parseLine, VERSION } from "./protocol.ts";
import { byteLength, canSplit, clean, keepEnd, oneLine, wholeCharacters } from "./text.ts";

const TICK_MS = 33;
/** With more changed entries than this, the whole list is cheaper. */
const RESEND = 24;

export interface SessionOptions {
  core: string;
  version: string;
  t3Commit: string;
  log(line: string): void;
  /** Called once, when the interface is gone or was sent away. */
  ended(why: string): void;
}

interface SentItem {
  /** The object it was made from, to skip unchanged items without comparing. */
  source: Item;
  /** Everything but the text, as JSON. */
  head: string;
  text: string;
  /** Bytes of `text` the interface holds, which is the offset of the next append. */
  held: number;
  streaming: boolean;
}

interface OpenThread {
  env: string;
  thread: string;
  head: string;
  /** Null until the first list. */
  items: Map<string, SentItem> | null;
  asks: Map<string, string> | null;
  /** The lineage as sent, and its row with the count of that row's changes. */
  lineage: string;
  row: { row: string; rev: number };
  /** Undefined while nobody looks at its agents, null until the first tree. */
  agents: SentAgents | null | undefined;
}

type Pending = { t: string; u: string };
const keyOf = (env: string, id: string): string => JSON.stringify([env, id]);

/** `text`, `cut` and `streaming` travel in appends; the rest decides whether an item must be sent again. */
function split(item: Item): { head: string; text: string; streaming: boolean } {
  const { text = "", cut: _cut, streaming = false, ...rest } = item;
  return { head: JSON.stringify(rest), text: clean(streaming ? wholeCharacters(text) : text), streaming };
}

export class Session {
  #socket: Duplex;
  #backend: Backend;
  #o: SessionOptions;
  #timer: NodeJS.Timeout;
  #greeted = false;
  #ended = false;
  #held = "";
  /** The rest of a list whose first part is out. Nothing else about state may come between its parts. */
  #list: FromCore[] = [];
  /** Latest answer per `u`: a step may be skipped, the last one may not. */
  #answers = new Map<string, FromCore & Pending>();
  #assets = new Map<string, Asset>();
  /** The newest of the tab that is looked at. */
  #frame: Frame | null = null;
  #watched: { env: string; ref: string } | null = null;
  #dirtyEnvs = true;
  #dirtyTail = true;
  /** What the app takes it for before it is told. */
  #tail = "missing";
  #dirtyRows = new Set<string>();
  #dirtyAsks = new Set<string>();
  #dirtyProjects = new Set<string>();
  #dirtyViews = new Set<string>();
  #dirtyFamilies = new Set<string>();
  #envs: Map<string, string> | null = null;
  #rows = new Map<string, { sync: string; items: Map<string, string> }>();
  #asks = new Map<string, Map<string, string>>();
  #revs = new Map<string, number>();
  #open = new Map<string, OpenThread>();
  #pairing: Pairing["step"] | null = null;
  #run = "";
  #projects = new Map<string, string>();
  #models = new Map<string, string>();
  /** Machines beyond the limit, as last reported. */
  #leftOut = 0;
  /** Rows and waiting requests that could not be shown, by machine and thread, as last reported. */
  #unshown = new Map<string, number>();

  constructor(socket: Duplex, backend: Backend, o: SessionOptions) {
    this.#socket = socket;
    this.#backend = backend;
    this.#o = o;
    const decoder = new StringDecoder("utf8");
    socket.on("data", (d: Buffer) => {
      this.#held += decoder.write(d);
      this.#read();
    });
    socket.on("error", () => this.end("socket error"));
    socket.on("end", () => this.end("closed"));
    socket.on("close", () => this.end("closed"));
    backend.listen({
      envs: () => (this.#dirtyEnvs = true),
      rows: (env) => (this.#dirtyRows.add(env), this.#dirtyProjects.add(env)),
      asks: (env) => this.#dirtyAsks.add(env),
      view: (env, thread) => this.#dirtyViews.add(keyOf(env, thread)),
      family: (env, thread) => this.#dirtyFamilies.add(keyOf(env, thread)),
      asset: (a) => this.#assets.set(keyOf(a.env, a.ref), a),
      frame: (f) => (this.#frame = f),
      pairing: (p) => {
        this.#pairing = p.step;
        this.#answer({ t: "pairing", ...p });
      },
      tailnet: () => (this.#dirtyTail = true),
      notice: (n) => this.#write({ t: "notice", ...n }),
      ack: (a) => this.#answer({ t: "ack", ...a }),
      found: (f) => this.#answer({ t: "found", ...f }),
    });
    this.#timer = setInterval(() => this.#tick(), TICK_MS);
  }

  /** Says goodbye if the interface is still there. */
  stop(reason: "stopping" | "crash"): void {
    this.#bye({ t: "bye", reason });
  }

  end(why: string): void {
    if (this.#ended) return;
    this.#ended = true;
    clearInterval(this.#timer);
    this.#backend.listen(null);
    for (const { env, thread } of this.#open.values()) this.#backend.close(env, thread);
    if (this.#watched !== null) this.#backend.watch(this.#watched.env, this.#watched.ref, false);
    this.#open.clear();
    this.#socket.end();
    this.#o.ended(why);
  }

  get #roomy(): boolean {
    return this.#socket.writableLength < LIMITS.backlog;
  }

  #write(m: FromCore): void {
    if (this.#ended || !this.#greeted) return;
    this.#put(m);
  }

  #put(m: FromCore): void {
    try {
      this.#socket.write(encodeLine("core", m));
    } catch (e) {
      // Our own mistake. The message names the place in the protocol, never a value.
      this.#o.log(`protocol: ${(e as Error).message}`);
      if (m.t !== "notice") this.#put({ t: "notice", level: "error", text: `The core could not send: ${m.t}` });
    }
  }

  #bye(m: Extract<FromCore, { t: "bye" }>): void {
    if (this.#ended) return;
    this.#put(m);
    this.end(m.reason);
  }

  #answer(m: FromCore & Pending): void {
    // Later answers go to the back, so that the order of the last states is the order in which they happened.
    this.#answers.delete(`${m.t} ${m.u}`);
    this.#answers.set(`${m.t} ${m.u}`, m);
  }

  // ------------------------------------------------------------------------------------------------------------ reading

  /** Answers cannot be coalesced, so commands wait while the interface does not read. */
  #read(): void {
    while (!this.#ended) {
      if (!this.#roomy) return void this.#socket.pause();
      const nl = this.#held.indexOf("\n");
      if (nl < 0) break;
      const line = this.#held.slice(0, nl);
      this.#held = this.#held.slice(nl + 1);
      if (byteLength(line) + 1 > LIMITS.uiLine) return this.#bye({ t: "bye", reason: "crash", text: "A line was too long" });
      this.#line(line);
    }
    if (byteLength(this.#held) > LIMITS.uiLine) this.#bye({ t: "bye", reason: "crash", text: "A line was too long" });
  }

  #line(line: string): void {
    const parsed = parseLine("ui", line);
    if (!this.#greeted) {
      if (!parsed.ok || parsed.msg.t !== "hello") return this.#bye({ t: "bye", reason: "bad_hello" });
      if (parsed.msg.v !== VERSION) return this.#bye({ t: "bye", reason: "version", v: VERSION });
      this.#greeted = true;
      this.#run = parsed.msg.run;
      const { acts } = this.#backend;
      this.#put({
        t: "welcome", v: VERSION, core: this.#o.core, version: this.#o.version, t3_commit: this.#o.t3Commit, writes: acts,
        features: ["pairing", "older", "detail", "assets", "tailnet", "lineage", "diff", "pull", "find", "watch", ...(acts ? ["act", "projects", "models", "pictures"] : [])],
      });
      for (const n of this.#backend.news()) this.#write({ t: "notice", ...n });
      return;
    }
    if (parsed.ok) return this.#command(parsed.msg);
    if ("unknown" in parsed) return this.#write({ t: "notice", level: "warning", what: "unknown_message", text: `This version does not know: ${oneLine(parsed.unknown, 80)}` });
    this.#o.log(`interface: ${parsed.error}`);
    const u = usable(line);
    if (u === null) return this.#write({ t: "notice", level: "warning", what: "bad_message", text: "The interface sent a message that cannot be read" });
    const op = parsed.error === "do.op: unknown word";
    this.#answer({ t: "ack", u, state: "refused", reason: op ? "unknown_op" : "bad_request", text: op ? "This version does not know that action" : "The request was not understood" });
  }

  #command(m: FromUi): void {
    const b = this.#backend;
    switch (m.t) {
      case "hello":
        return this.#write({ t: "notice", level: "warning", what: "bad_message", text: "A second hello was ignored" });
      case "ping":
        return this.#write({ t: "pong", n: m.n });
      case "wake":
        return b.wake(m.why);
      case "tailnet_set":
        return b.setTailnet(m.on);
      case "retry":
        return b.retry(m.env);
      case "pair":
        return b.pair(m.u, m.url);
      case "pair_cancel":
        return b.cancelPairing(m.u);
      case "forget":
        return void this.#forget(m.u, m.env);
      case "open":
        return this.#openThread(m.env, m.thread);
      case "close":
        return this.#closeThread(keyOf(m.env, m.thread));
      case "older":
        return void this.#older(m.env, m.thread);
      case "detail":
        return void this.#detail(m.env, m.thread, m.item);
      case "diff":
        return void this.#diff(m.env, m.thread, m.item);
      case "pull":
        return void this.#pull(m.env, m.thread, m.repo, m.number);
      case "agents":
        return this.#lookAtAgents(m.env, m.thread, m.on);
      case "fetch":
        return b.fetch(m.env, m.ref);
      case "find":
        return b.find(m.u, m.text);
      case "watch":
        this.#watched = m.on ? { env: m.env, ref: m.ref } : null;
        this.#frame = null;
        return b.watch(m.env, m.ref, m.on);
      case "do":
        // A number of another run could be one that was used already.
        if (b.acts && !m.u.startsWith(`${this.#run}.`)) return this.#answer({ t: "ack", u: m.u, state: "refused", reason: "bad_request", text: "This action belongs to another run of the app" });
        return b.act(m);
      case "query":
        return this.#answer({ t: "ack", ...b.query(m.u) });
    }
  }

  async #forget(u: string, env: string): Promise<void> {
    try {
      await this.#backend.forget(env);
    } catch (e) {
      this.#o.log(`forget: ${(e as Error).name}`);
      return this.#answer({ t: "ack", u, state: "refused", reason: "other", text: "The login could not be removed" });
    }
    this.#flushEnvs();
    this.#answer({ t: "ack", u, state: "recorded" });
  }

  #openThread(env: string, thread: string): void {
    const key = keyOf(env, thread);
    // Opening again asks for everything again; only close, closed, gone and off end the look at its agents.
    const looked = this.#open.get(key)?.agents !== undefined;
    this.#open.delete(key);
    if (this.#open.size >= LIMITS.openThreads) {
      const oldest = this.#open.entries().next().value!;
      this.#closeThread(oldest[0]);
      this.#write({ t: "view", env: oldest[1].env, thread: oldest[1].thread, state: "closed" });
    }
    this.#open.set(key, { env, thread, head: "", items: null, asks: null, lineage: "", row: { row: "", rev: 0 }, agents: undefined });
    this.#backend.open(env, thread);
    this.#dirtyViews.add(key);
    if (looked) this.#lookAtAgents(env, thread, true);
  }

  #closeThread(key: string): void {
    const view = this.#open.get(key);
    if (view === undefined) return;
    this.#open.delete(key);
    this.#dirtyViews.delete(key);
    this.#dirtyFamilies.delete(key);
    this.#backend.close(view.env, view.thread);
  }

  #lookAtAgents(env: string, thread: string, on: boolean): void {
    const key = keyOf(env, thread);
    const view = this.#open.get(key);
    if (view === undefined || (!on && view.agents === undefined)) return;
    view.agents = on ? null : undefined;
    // Parts of a tree that nobody looks at any more, or that a new one replaces.
    this.#list = this.#list.filter((m) => m.t !== "tree" || keyOf(m.env, m.thread) !== key);
    this.#backend.look(env, thread, on);
    this.#dirtyFamilies.add(key);
  }

  async #older(env: string, thread: string): Promise<void> {
    const view = this.#open.get(keyOf(env, thread));
    const before = view?.items?.keys().next().value;
    if (view === undefined || before === undefined) return;
    const place = (): number => (this.#backend.view(env, thread)?.items ?? []).findIndex((i) => i.id === before);
    if (place() <= 0) await this.#backend.older(env, thread).catch(() => this.#o.log("older: failed"));
    const now = this.#backend.view(env, thread);
    const end = place();
    // Meanwhile closed, opened again, sent anew, or answered already: the page would not fit in front of what is there.
    if (now === undefined || end < 0 || this.#open.get(keyOf(env, thread)) !== view || view.items?.keys().next().value !== before) return;
    const page = now.items.slice(Math.max(0, end - LIMITS.olderPage), end);
    const sent = page.map((source) => this.#present(source));
    // The newest part that fits one line; the rest comes with the next request.
    const fit = parts(sent.map((s) => s.wire).toReversed())[0]!.length;
    const kept = sent.slice(sent.length - fit);
    this.#write({
      t: "items_before", env, thread, before, items: kept.map((s) => s.wire),
      has_older: end - kept.length > 0 || (now.hasOlder && kept.length > 0),
    });
    view.items = new Map([...kept.map((s) => [s.wire.id, s.sent] as const), ...view.items!]);
  }

  /** Told in parts, as other lists. A thread that was closed meanwhile gets no answer. */
  async #diff(env: string, thread: string, item: string | undefined): Promise<void> {
    const got = await this.#backend.diff(env, thread, item).catch(() => ({ ok: false as const, reason: "T3 did not answer" }));
    if (!this.#open.has(keyOf(env, thread))) return;
    const head = { t: "diff_is" as const, env, thread, ...(item === undefined ? {} : { item }) };
    if (!got.ok) return this.#write({ ...head, ok: false, first: true, last: true, files: [], text: oneLine(got.reason, LIMITS.short) || "Not available" });
    const all = parts(got.files);
    this.#sendList(all.map((files, i) => ({ ...head, ok: true, first: i === 0, last: i === all.length - 1, files, ...(got.more ? { more: got.more } : {}), ...(got.cut ? { cut: true } : {}) })));
  }

  async #pull(env: string, thread: string, repo: string, number: number): Promise<void> {
    const got = await this.#backend.pull(env, thread, repo, number).catch(() => ({ ok: false, checks: [], notes: [], text: "T3 did not answer" }));
    if (this.#open.has(keyOf(env, thread))) this.#write({ t: "pull_is", env, thread, repo, number, ...got });
  }

  async #detail(env: string, thread: string, item: string): Promise<void> {
    const got = await this.#backend.detail(env, thread, item).catch(() => ({ ok: false as const, reason: "T3 did not answer" }));
    if (!got.ok) return this.#write({ t: "detail_is", env, thread, item, ok: false, reason: oneLine(got.reason, LIMITS.short) || "Not available" });
    const fitted = fitItem({ kind: "agent", id: "detail", at_ms: 0, text: clean(got.text) }) as { text: string; cut?: number };
    this.#write({ t: "detail_is", env, thread, item, ok: true, text: fitted.text, ...(fitted.cut ? { cut: fitted.cut } : {}) });
  }

  // ------------------------------------------------------------------------------------------------------------ writing

  #tick(): void {
    if (this.#ended) return;
    try {
      if (this.#greeted) this.#flush();
      if (this.#socket.isPaused() && this.#roomy) {
        this.#socket.resume();
        this.#read();
      }
    } catch (e) {
      this.#o.log(`session: ${(e as Error).name} while updating the interface`);
      this.#bye({ t: "bye", reason: "crash" });
    }
  }

  /** Writes what is most wanted first and stops as soon as the interface is behind. */
  #flush(): void {
    for (const [key, m] of this.#answers) {
      if (!this.#roomy) return;
      this.#answers.delete(key);
      this.#write(m);
    }
    while (this.#list.length > 0) {
      if (!this.#roomy) return;
      this.#write(this.#list.shift()!);
    }
    if (!this.#roomy) return;
    // A machine being paired is announced after `done`, not while its login is being saved.
    if (this.#dirtyEnvs && this.#pairing !== "saving") this.#flushEnvs();
    if (this.#dirtyTail) {
      this.#dirtyTail = false;
      const tail = this.#backend.tailnet();
      if (tail.state !== this.#tail || tail.state !== "missing") this.#write({ t: "tailnet", ...tail });
      this.#tail = tail.state;
    }
    for (const env of this.#dirtyRows) {
      if (!this.#roomy || this.#list.length > 0) return;
      if (!this.#envs!.has(env)) continue;
      this.#dirtyRows.delete(env);
      this.#flushRows(env);
    }
    for (const env of this.#dirtyAsks) {
      if (!this.#roomy || this.#list.length > 0) return;
      if (!this.#envs!.has(env)) continue;
      this.#dirtyAsks.delete(env);
      const asks = this.#backend.asks(env);
      // Most machines never have any, and an empty list says nothing new about them.
      if (asks.length > 0 || this.#asks.has(env)) this.#asks.set(env, this.#sendAsks(env, "", asks, this.#asks.get(env) ?? null));
    }
    for (const env of this.#dirtyProjects) {
      if (!this.#roomy || this.#list.length > 0) return;
      if (!this.#envs!.has(env)) continue;
      this.#dirtyProjects.delete(env);
      this.#flushProjects(env);
    }
    for (const [key, asset] of this.#assets) {
      if (!this.#roomy || this.#list.length > 0) return;
      this.#assets.delete(key);
      this.#write({ t: "asset", ...asset });
    }
    if (this.#frame !== null) {
      if (!this.#roomy || this.#list.length > 0) return;
      const frame = this.#frame;
      this.#frame = null;
      this.#write({ t: "frame", ...frame });
    }
    for (const key of this.#dirtyViews) {
      if (!this.#roomy || this.#list.length > 0) return;
      this.#dirtyViews.delete(key);
      const view = this.#open.get(key);
      if (view !== undefined) this.#flushView(key, view);
    }
    for (const key of this.#dirtyFamilies) {
      if (!this.#roomy || this.#list.length > 0) return;
      this.#dirtyFamilies.delete(key);
      const view = this.#open.get(key);
      if (view === undefined) continue;
      this.#flushLineage(view);
      this.#flushAgents(view);
    }
  }

  /** Writes the first part now and the others when there is room. */
  #sendList(all: FromCore[]): void {
    this.#write(all[0]!);
    this.#list.push(...all.slice(1));
  }

  #flushEnvs(): void {
    this.#dirtyEnvs = false;
    const all = this.#backend.envs();
    const envs = all.filter(isShowableEnv).slice(0, LIMITS.envs);
    const left = all.length - envs.length;
    if (left > 0 && left !== this.#leftOut) this.#write({ t: "notice", level: "warning", what: "too_many_machines", text: `${left} more machines are paired than can be shown`, count: left });
    this.#leftOut = left;
    const now = new Map(envs.map((e) => [e.id, JSON.stringify(e)]));
    const was = this.#envs;
    this.#envs = now;
    for (const id of now.keys()) {
      if (was?.has(id)) continue;
      this.#dirtyRows.add(id);
      this.#dirtyAsks.add(id);
      this.#dirtyProjects.add(id);
    }
    if (was === null) return this.#write({ t: "envs", items: envs });
    for (const id of was.keys()) {
      if (now.has(id)) continue;
      this.#write({ t: "env_gone", id });
      this.#rows.delete(id);
      this.#asks.delete(id);
      this.#projects.delete(id);
      this.#models.delete(id);
      for (const [key, view] of this.#open) if (view.env === id) this.#closeThread(key);
      // Parts of a list that are still waiting belong to a machine that no longer exists.
      this.#list = this.#list.filter((m) => !("env" in m) || m.env !== id);
    }
    for (const e of envs) if (was.get(e.id) !== now.get(e.id)) this.#write({ t: "env", item: e });
  }

  /** Says how many are missing, when that number changes. */
  #missing(env: string, thread: string, count: number, text: string): void {
    const key = keyOf(env, thread);
    if (count > 0 && count !== this.#unshown.get(key)) this.#write({ t: "notice", level: "warning", env, what: thread === "" ? "threads_left_out" : "requests_left_out", text, count });
    this.#unshown.set(key, count);
  }

  #flushRows(env: string): void {
    const { sync, items } = this.#backend.rows(env);
    const sound = items.map((r) => showableRow(r, this.#o.log)).filter((r) => r !== null);
    this.#missing(env, "", items.length - sound.length, `${items.length - sound.length} threads cannot be shown here`);
    const rows = sound.slice(0, LIMITS.threads);
    const now = new Map(rows.map((r) => [r.id, JSON.stringify(r)]));
    const was = this.#rows.get(env);
    this.#rows.set(env, { sync, items: now });
    const changed = rows.filter((r) => was?.items.get(r.id) !== now.get(r.id));
    const withRev = rows.map((r) => {
      const key = keyOf(env, r.id);
      const rev = (this.#revs.get(key) ?? 0) + (was?.items.get(r.id) === now.get(r.id) ? 0 : 1);
      this.#revs.set(key, rev);
      return { ...r, rev };
    });
    if (was === undefined || was.sync !== sync || changed.length > RESEND) {
      const all = parts(withRev);
      return this.#sendList(all.map((part, i) => ({ t: "threads", env, sync, first: i === 0, last: i === all.length - 1, items: part })));
    }
    for (const id of was.items.keys()) if (!now.has(id)) this.#write({ t: "thread_gone", env, id });
    const ids = new Set(changed.map((r) => r.id));
    for (const item of withRev) if (ids.has(item.id)) this.#write({ t: "thread", env, item });
  }

  #flushProjects(env: string): void {
    const models = this.#backend.models(env).slice(0, LIMITS.models);
    const known = JSON.stringify(models);
    if (known !== (this.#models.get(env) ?? "[]")) this.#write({ t: "models", env, items: models });
    this.#models.set(env, known);
    const projects = this.#backend.projects(env).slice(0, LIMITS.projects);
    const now = JSON.stringify(projects);
    if (now === (this.#projects.get(env) ?? "[]")) return;
    this.#projects.set(env, now);
    const all = parts(projects);
    this.#sendList(all.map((part, i) => ({ t: "projects", env, first: i === 0, last: i === all.length - 1, items: part })));
  }

  #flushView(key: string, view: OpenThread): void {
    const { env, thread } = view;
    const now = this.#backend.view(env, thread);
    if (now === undefined) return;
    const oldest = view.items?.keys().next().value;
    const found = oldest === undefined ? -1 : now.items.findIndex((i) => i.id === oldest);
    // Something held now stands before the oldest: the order changed, and the list has to start anew.
    const from = now.items.slice(0, Math.max(0, found)).some((i) => view.items!.has(i.id)) ? -1 : found;
    const start = from >= 0 ? from : Math.max(0, now.items.length - LIMITS.items);
    const head: FromCore = {
      t: "view", env, thread, state: now.state, has_older: start > 0 || now.hasOlder,
      ...(now.text ? { text: oneLine(now.text, LIMITS.short) } : {}),
      ...(now.next ? { next: oneLine(now.next, LIMITS.short) } : {}),
    };
    // Before the first words of a thread, so that it never stands there without its place.
    if (now.state === "live" || now.state === "cached") this.#flushLineage(view);
    if (now.state === "gone" && view.agents !== undefined) this.#lookAtAgents(env, thread, false);
    const encoded = JSON.stringify(head);
    if (encoded !== view.head) this.#write(head);
    view.head = encoded;
    // While a thread loads there is nothing to replace the old rows with.
    if (now.state === "loading" && now.items.length === 0) return;
    if (view.items === null || !this.#updateItems(view, now.items.slice(start), from >= 0)) this.#resendItems(view, now.items.slice(-LIMITS.items));
    if (this.#list.length > 0) return void this.#dirtyViews.add(key);
    view.asks = this.#sendAsks(env, thread, now.asks, view.asks);
  }

  #flushLineage(view: OpenThread): void {
    const now = this.#backend.lineage(view.env, view.thread);
    if (now === undefined) return;
    const encoded = JSON.stringify(now);
    if (encoded === view.lineage) return;
    const { line, sent } = lineageLine({ env: view.env, thread: view.thread }, now, view.row, this.#o.log);
    view.lineage = encoded;
    view.row = sent;
    this.#write(line);
  }

  #flushAgents(view: OpenThread): void {
    if (view.agents === undefined) return;
    const now = this.#backend.agents(view.env, view.thread);
    if (now === undefined) return;
    const { list, lines, sent } = agentLines({ env: view.env, thread: view.thread }, now, view.agents, RESEND, this.#o.log);
    view.agents = sent;
    if (list.length > 0) this.#sendList(list);
    for (const m of lines) this.#write(m);
  }

  #present(source: Item, textMax?: number): { wire: Item; sent: SentItem } {
    const { head, text, streaming } = split(source);
    const { text: _text, cut: _cut, ...rest } = source;
    const wire = showable(fitItem(text === "" ? (rest as Item) : ({ ...rest, text } as Item), textMax), this.#o.log);
    return { wire, sent: { source, head, text, held: byteLength(wire.text ?? ""), streaming } };
  }

  #resendItems(view: OpenThread, items: readonly Item[]): void {
    const { env, thread } = view;
    const sent = items.map((i) => this.#present(i));
    view.items = new Map(sent.map((s) => [s.wire.id, s.sent]));
    const all = parts(sent.map((s) => s.wire));
    this.#sendList(all.map((part, i) => ({ t: "items", env, thread, first: i === 0, last: i === all.length - 1, items: part })));
  }

  /** Writes the difference. False when the whole list is simpler: another order, or too many changes. */
  #updateItems(view: OpenThread, items: readonly Item[], anchored: boolean): boolean {
    const { env, thread } = view;
    const sent = view.items!;
    if (!anchored && sent.size > 0) return false;
    const ids = new Set(items.map((i) => i.id));
    const kept = [...sent.keys()].filter((id) => ids.has(id));
    const known = items.filter((i) => sent.has(i.id));
    if (known.some((i, n) => i.id !== kept[n])) return false;
    if (items.filter((i) => sent.get(i.id)?.source !== i).length > RESEND) return false;
    for (const id of sent.keys()) if (!ids.has(id)) this.#write({ t: "item_gone", env, thread, id });
    const next = new Map<string, SentItem>();
    let after = "";
    for (const item of items) {
      const was = sent.get(item.id);
      next.set(item.id, was?.source === item ? was : this.#updateItem(view, after, item, was));
      after = item.id;
    }
    view.items = next;
    return true;
  }

  #updateItem({ env, thread }: OpenThread, after: string, item: Item, was: SentItem | undefined): SentItem {
    const now = split(item);
    if (was !== undefined && was.head === now.head && now.text.startsWith(was.text) && canSplit(now.text, was.text.length)) {
      const more = now.text.slice(was.text.length);
      const held = was.held + byteLength(more);
      if (more === "" && was.streaming === now.streaming) return { ...was, source: item };
      if (held <= LIMITS.text) {
        this.#write({ t: "append", env, thread, id: item.id, at: was.held, text: more, streaming: now.streaming });
        return { source: item, ...now, held };
      }
    }
    // A text that outgrew its limit while growing starts again with less, so that the next words fit behind it.
    const { wire, sent } = this.#present(item, was !== undefined && now.streaming ? LIMITS.textAfterCut : undefined);
    this.#write({ t: "item", env, thread, after, item: wire });
    return sent;
  }

  /** Writes what changed since `was` and returns what the interface has now. */
  #sendAsks(env: string, thread: string, asks: readonly Ask[], was: Map<string, string> | null): Map<string, string> {
    const items = pickAsks(asks).map((a) => fitAsk(a, this.#o.log));
    const waiting = (all: readonly Ask[]): number => all.filter((a) => a.state === "pending").length;
    const left = waiting(asks) - waiting(items);
    if (thread !== "") this.#missing(env, thread, left, `${left} more requests wait than can be shown`);
    const now = new Map(items.map((a) => [a.id, JSON.stringify(a)]));
    const ids = [...now.keys()];
    // `ask` can only change one or add it at the end. Another order, as in a sorted queue, needs the list.
    if (was === null || [...was.keys()].some((id, i) => ids[i] !== id)) {
      const all = parts(items);
      this.#sendList(all.map((part, i) => ({ t: "asks", env, thread, first: i === 0, last: i === all.length - 1, items: part })));
      return now;
    }
    for (const item of items) if (was.get(item.id) !== now.get(item.id)) this.#write({ t: "ask", env, thread, item });
    return now;
  }
}

/** The `u` of a message that is otherwise broken, so that whoever waits for it gets an answer. */
function usable(line: string): string | null {
  try {
    const u: unknown = JSON.parse(line)?.u;
    return typeof u === "string" && u !== "" && keepEnd(clean(u), LIMITS.id).text === u ? u : null;
  } catch {
    return null;
  }
}
