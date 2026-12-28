/** The other end of the socket, as strict as the protocol allows: it applies every line and fails on any that does not fit. */
import assert from "node:assert/strict";
import type { Duplex } from "node:stream";
import { type Ask, check, type Env, type FromCore, type FromUi, type Item, LIMITS, type Node, type Thread } from "../src/protocol.ts";

export const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function until<T>(what: string, get: () => T | undefined | false | null, limit = 5_000): Promise<T> {
  const end = Date.now() + limit;
  for (;;) {
    const got = get();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(5);
  }
}

type Named<T extends FromCore["t"]> = Extract<FromCore, { t: T }>;
interface OpenThread {
  view?: Named<"view">;
  items: Item[];
  asks: Ask[];
  lineage?: Named<"lineage">;
  tree?: { state: string; text?: string; overLimit: number; complete: boolean; nodes: Map<string, Node> };
}

/** Every node hangs under one that is there, and none under itself. */
export function whole(nodes: ReadonlyMap<string, Node>): void {
  assert.ok(nodes.size <= LIMITS.nodes, "too many nodes");
  for (const n of nodes.values()) {
    let up = n;
    for (let steps = 0; up.under !== undefined; steps++) {
      assert.ok(steps <= nodes.size, "a circle");
      const next = nodes.get(up.under);
      assert.ok(next, "a node under one that is not there");
      up = next;
    }
  }
}

export class Ui {
  lines: FromCore[] = [];
  welcome?: Named<"welcome">;
  bye?: Named<"bye">;
  envs = new Map<string, Env>();
  rows = new Map<string, { sync: string; complete: boolean; items: Map<string, Thread> }>();
  open = new Map<string, OpenThread>();
  assets = new Map<string, Named<"asset">>();
  /** The first broken rule. Thrown from a stream event it would be lost. */
  wrong: Error | null = null;
  closed = false;
  socket: Duplex;

  constructor(socket: Duplex, hello: object | null = { t: "hello", v: 2, run: "run-1" }) {
    this.socket = socket;
    let held = "";
    socket.setEncoding("utf8");
    socket.on("data", (d: string) => {
      const lines = (held + d).split("\n");
      held = lines.pop()!;
      for (const line of lines) {
        try {
          this.#take(line);
        } catch (e) {
          this.wrong ??= e as Error;
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => (this.closed = true));
    socket.on("end", () => (this.closed = true));
    if (hello !== null) this.raw(JSON.stringify(hello));
  }

  raw(line: string): void {
    this.socket.write(`${line}\n`);
  }
  send(m: FromUi): void {
    this.raw(JSON.stringify(m));
  }
  of<T extends FromCore["t"]>(t: T): Named<T>[] {
    return this.lines.filter((m): m is Named<T> => m.t === t);
  }
  last<T extends FromCore["t"]>(t: T, fits: (m: Named<T>) => boolean = () => true): Named<T> | undefined {
    return this.of(t).findLast(fits);
  }
  thread(env: string, id: string): OpenThread {
    const key = `${env} ${id}`;
    const open = this.open.get(key) ?? { items: [], asks: [] };
    this.open.set(key, open);
    return open;
  }
  row(env: string, id: string): Thread | undefined {
    return this.rows.get(env)?.items.get(id);
  }
  async until<T>(what: string, get: () => T | undefined | false | null, limit?: number): Promise<T> {
    const got = await until(what, () => (this.wrong === null ? get() : true), limit);
    if (this.wrong !== null) throw this.wrong;
    return got as T;
  }

  #take(line: string): void {
    assert.ok(Buffer.byteLength(line) < 256 * 1024, "line too long");
    const parsed = check("core", JSON.parse(line), "strict");
    assert.ok(parsed.ok, "error" in parsed ? parsed.error : "unknown message");
    const m = parsed.msg;
    this.lines.push(m);
    if (this.welcome === undefined && m.t !== "bye") assert.equal(m.t, "welcome", "the first answer");
    switch (m.t) {
      case "welcome":
        this.welcome = m;
        return;
      case "bye":
        this.bye = m;
        return;
      case "envs":
        this.envs = new Map(m.items.map((e) => [e.id, e]));
        return;
      case "env":
        this.envs.set(m.item.id, m.item);
        return;
      case "env_gone":
        assert.ok(this.envs.delete(m.id), "a machine goes that never came");
        this.rows.delete(m.id);
        for (const key of this.open.keys()) if (key.startsWith(`${m.id} `)) this.open.delete(key);
        return;
      case "threads": {
        assert.ok(this.envs.has(m.env), "rows before their machine");
        if (m.first) this.rows.set(m.env, { sync: m.sync, complete: false, items: new Map() });
        const list = this.rows.get(m.env)!;
        assert.equal(list.complete, false, "a part without a first part");
        for (const row of m.items) list.items.set(row.id, row);
        list.complete = m.last;
        return;
      }
      case "thread": {
        const list = this.rows.get(m.env)!;
        assert.ok(list.complete, "a row inside a list");
        assert.ok((list.items.get(m.item.id)?.rev ?? 0) < m.item.rev, "rev must rise");
        list.items.set(m.item.id, m.item);
        return;
      }
      case "thread_gone":
        assert.ok(this.rows.get(m.env)!.items.delete(m.id), "a row goes that never came");
        return;
      case "view":
        if (m.state === "live" || m.state === "cached") assert.ok(this.thread(m.env, m.thread).lineage, "a thread without its lineage");
        this.thread(m.env, m.thread).view = m;
        if (m.state === "closed" || m.state === "gone") delete this.thread(m.env, m.thread).tree;
        return;
      case "lineage": {
        const open = this.thread(m.env, m.thread);
        assert.ok((m.up?.length ?? 0) > 0 === (m.rel !== undefined), "rel goes with up");
        assert.ok(m.talks || m.why, "silent without a reason");
        const above = (m.up ?? []).map((a) => `${a.env} ${a.thread}`);
        assert.equal(new Set([...above, `${m.env} ${m.thread}`]).size, above.length + 1, "a thread above itself");
        const was = open.lineage?.row;
        if (was && m.row) assert.ok(JSON.stringify(was) === JSON.stringify(m.row) || m.row.rev > was.rev, "rev must rise");
        open.lineage = m;
        return;
      }
      case "tree": {
        const open = this.thread(m.env, m.thread);
        if (m.first) open.tree = { state: m.state, ...(m.text ? { text: m.text } : {}), overLimit: m.over_limit ?? 0, complete: false, nodes: new Map() };
        assert.ok(open.tree && !open.tree.complete, "a part of a tree without a first part");
        assert.ok(m.state !== "failed" || m.text, "a failure without words");
        for (const n of m.items) open.tree.nodes.set(n.id, n);
        open.tree.complete = m.last;
        if (m.last) whole(open.tree.nodes);
        return;
      }
      case "node": {
        const tree = this.thread(m.env, m.thread).tree;
        assert.ok(tree?.complete, "a node without a tree");
        tree.nodes.set(m.item.id, m.item);
        return whole(tree.nodes);
      }
      case "node_gone": {
        const tree = this.thread(m.env, m.thread).tree;
        assert.ok(tree?.complete && tree.nodes.delete(m.id), "a node goes that never came");
        return whole(tree.nodes);
      }
      case "items": {
        const open = this.thread(m.env, m.thread);
        open.items = m.first ? [...m.items] : [...open.items, ...m.items];
        return;
      }
      case "items_before": {
        const open = this.thread(m.env, m.thread);
        if (open.items[0]?.id === m.before) open.items.unshift(...m.items);
        return;
      }
      case "item": {
        const { items } = this.thread(m.env, m.thread);
        const at = items.findIndex((i) => i.id === m.item.id);
        if (at >= 0) items[at] = m.item;
        else {
          const after = m.after === "" ? -1 : items.findIndex((i) => i.id === m.after);
          assert.ok(m.after === "" || after >= 0, "an item after one that is not there");
          items.splice(after + 1, 0, m.item);
        }
        return;
      }
      case "item_gone": {
        const { items } = this.thread(m.env, m.thread);
        const at = items.findIndex((i) => i.id === m.id);
        assert.ok(at >= 0, "an item goes that never came");
        items.splice(at, 1);
        return;
      }
      case "append": {
        const item = this.thread(m.env, m.thread).items.find((i) => i.id === m.id);
        assert.ok(item, "text for an item that is not there");
        assert.equal(m.at, Buffer.byteLength(item.text ?? ""), "append offset");
        item.text = (item.text ?? "") + m.text;
        item.streaming = m.streaming;
        return;
      }
      case "asks": {
        const open = this.thread(m.env, m.thread);
        open.asks = m.first ? [...m.items] : [...open.asks, ...m.items];
        return;
      }
      case "ask": {
        const { asks } = this.thread(m.env, m.thread);
        const at = asks.findIndex((a) => a.id === m.item.id);
        if (at >= 0) asks[at] = m.item;
        else asks.push(m.item);
        return;
      }
      case "asset":
        this.assets.set(`${m.env} ${m.ref}`, m);
        return;
    }
  }
}
