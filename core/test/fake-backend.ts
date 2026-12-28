/** T3 without T3: state a test sets by hand. */
import type { Ack } from "../src/acts.ts";
import type { Agents, Asset, Backend, Changes, Detail, Diff, Lineage, Notice, Project, PullState, Rows, Tail, ThreadView } from "../src/backend.ts";
import type { Ask, Do, Env, Item, Model, Node } from "../src/protocol.ts";

export const T0 = 1_798_142_400_000;
export const machine = (id: string, more: Partial<Env> = {}): Env => ({ id, name: id, phase: "online", ...more });
export const row = (id: string, more: Partial<Rows["items"][number]> = {}): Rows["items"][number] => ({
  id, title: id, project: "p", status: "ready", section: "active", updated_ms: T0, ...more,
});
export const agent = (id: string, text: string, streaming = false): Item => ({ kind: "agent", id, at_ms: T0, text, ...(streaming ? { streaming } : {}) });

export const node = (id: string, more: Partial<Node> = {}): Node => ({ id, order: id, kind: "subagent", title: id, state: "running", opens: false, talks: false, why: "no_thread", ...more });

export class FakeBackend implements Backend {
  machines: Env[] = [];
  lists = new Map<string, Rows>();
  threads = new Map<string, ThreadView>();
  /** Older pages, newest last, that `older` puts in front one at a time. */
  pages: Item[][] = [];
  questions: Ask[] = [];
  told: Notice[] = [];
  calls: string[] = [];
  changes: Changes | null = null;
  bodies = new Map<string, Detail>();
  lineages = new Map<string, Lineage>();
  trees = new Map<string, Agents>();
  #open = new Set<string>();
  #looked = new Set<string>();

  listen(changes: Changes | null): void {
    this.changes = changes;
  }
  news() {
    return this.told;
  }
  envs() {
    return this.machines;
  }
  rows(env: string): Rows {
    return this.lists.get(env) ?? { sync: "loading", items: [] };
  }
  asks() {
    return this.questions;
  }
  view(env: string, thread: string): ThreadView | undefined {
    const key = `${env}/${thread}`;
    return this.#open.has(key) ? (this.threads.get(key) ?? { state: "loading", hasOlder: false, items: [], asks: [] }) : undefined;
  }
  open(env: string, thread: string): void {
    this.calls.push(`open ${thread}`);
    // As the real one: it starts anew, and nobody looks at the agents yet.
    this.#looked.delete(`${env}/${thread}`);
    this.#open.add(`${env}/${thread}`);
  }
  close(env: string, thread: string): void {
    this.calls.push(`close ${thread}`);
    this.#open.delete(`${env}/${thread}`);
    this.#looked.delete(`${env}/${thread}`);
  }
  lineage(env: string, thread: string): Lineage | undefined {
    const key = `${env}/${thread}`;
    return this.#open.has(key) && this.threads.has(key) ? (this.lineages.get(key) ?? { talks: true, live: 0 }) : undefined;
  }
  look(env: string, thread: string, on: boolean): void {
    this.calls.push(`look ${thread} ${on}`);
    this.#looked[on ? "add" : "delete"](`${env}/${thread}`);
  }
  agents(env: string, thread: string): Agents | undefined {
    const key = `${env}/${thread}`;
    return this.#looked.has(key) ? (this.trees.get(key) ?? { state: "loading", items: [] }) : undefined;
  }
  async older(env: string, thread: string): Promise<void> {
    const view = this.threads.get(`${env}/${thread}`)!;
    const page = this.pages.pop() ?? [];
    this.set(env, thread, { items: [...page, ...view.items], hasOlder: this.pages.length > 0 });
  }
  async detail(_env: string, _thread: string, item: string): Promise<Detail> {
    return this.bodies.get(item) ?? { ok: false, reason: "nothing" };
  }
  diffs = new Map<string, Diff>();
  async diff(_env: string, _thread: string, item: string | undefined): Promise<Diff> {
    return this.diffs.get(item ?? "") ?? { ok: false, reason: "nothing" };
  }
  async pull(): Promise<PullState> {
    return { ok: true, checks: [{ name: "test", state: "failed" }], notes: [] };
  }
  fetch(env: string, ref: string): void {
    this.changes?.asset({ env, ref, state: "loading" } satisfies Asset);
  }
  find(u: string, text: string): void {
    this.calls.push(`find ${text}`);
    this.changes?.found({ u, items: [], waiting: this.machines.length });
  }
  watch(env: string, ref: string, on: boolean): void {
    this.calls.push(`watch ${ref} ${on}`);
    if (on) this.changes?.frame({ env, ref, state: "loading" });
  }
  pair(u: string): void {
    this.changes?.pairing({ u, step: "failed", reason: "busy" });
  }
  cancelPairing(): void {}
  tail: Tail = { state: "missing" };
  tailnet() {
    return this.tail;
  }
  setTailnet(on: boolean): void {
    this.tail = { state: on ? "starting" : "off" };
    this.changes?.tailnet();
  }
  async forget(env: string): Promise<void> {
    this.machines = this.machines.filter((m) => m.id !== env);
    this.changes?.envs();
  }
  acts = false;
  acks = new Map<string, Ack>();
  done: Do[] = [];
  places: Project[] = [];
  offers: Model[] = [];
  models(): Model[] {
    return this.offers;
  }
  projects(): Project[] {
    return this.places;
  }
  act(d: Do): void {
    this.done.push(d);
    this.changes?.ack(this.acts ? this.query(d.u) : { u: d.u, state: "refused", reason: "read_only" });
  }
  query(u: string): Ack {
    return this.acks.get(u) ?? { u, state: "refused", reason: "never_seen" };
  }
  retry(env: string | undefined): void {
    this.calls.push(`retry ${env ?? "all"}`);
  }
  wake(why: string): void {
    this.calls.push(`wake ${why}`);
  }

  list(env: string, items: Rows["items"], sync: Rows["sync"] = "live"): void {
    this.lists.set(env, { sync, items });
    this.changes?.rows(env);
  }
  set(env: string, thread: string, view: Partial<ThreadView>): void {
    const key = `${env}/${thread}`;
    this.threads.set(key, { state: "live", hasOlder: false, items: [], asks: [], ...this.threads.get(key), ...view });
    this.changes?.view(env, thread);
  }
  from(env: string, thread: string, lineage: Lineage): void {
    this.lineages.set(`${env}/${thread}`, lineage);
    this.changes?.family(env, thread);
  }
  tree(env: string, thread: string, items: Node[], more: Partial<Agents> = {}): void {
    this.trees.set(`${env}/${thread}`, { state: "live", items, ...more });
    this.changes?.family(env, thread);
  }
  /** Replaces one item and keeps the others the same objects, as T3 does. */
  put(env: string, thread: string, item: Item): void {
    const { items } = this.threads.get(`${env}/${thread}`)!;
    this.set(env, thread, { items: items.some((i) => i.id === item.id) ? items.map((i) => (i.id === item.id ? item : i)) : [...items, item] });
  }
}
