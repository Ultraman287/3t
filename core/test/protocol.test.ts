/** Every recorded line in fixtures/protocol passes the validator, and every session obeys the ordering rules. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { type FromCore, type FromUi, LIMITS, type Mode, type Sender, encodeLine, parseLine, senderOf } from "../src/protocol.ts";

const fixtures = new URL("../../fixtures/", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, fixtures), "utf8");
const lines = (name: string): string[] => read(`protocol/${name}.jsonl`).trimEnd().split("\n");
const size = (s: string): number => Buffer.byteLength(s, "utf8");
const sessions = ["two-machines", "streaming", "items", "requests", "pairing", "recovery", "limits", "lineage", "overview", "changes"];

function parse(line: string, mode: Mode): FromUi | FromCore {
  const from = senderOf(JSON.parse(line).t);
  assert.ok(from, `unknown message: ${line.slice(0, 80)}`);
  const got = parseLine(from, line, mode);
  assert.ok(got.ok, "error" in got ? got.error : "unknown");
  return got.msg;
}

/** A small interface that only checks what docs/PROTOCOL.md promises about order. */
class Replay {
  envs = new Set<string>();
  revs = new Map<string, number>();
  /** Bytes held per item, by thread. */
  held = new Map<string, Map<string, number>>();
  partial = new Map<string, boolean>();
  /** Threads with a view that is not over, and the agents of those whose agents were asked for: each with the one above it. */
  views = new Set<string>();
  trees = new Map<string, Map<string, string | undefined>>();

  part(key: string, m: { first: boolean; last: boolean }): void {
    assert.ok(m.first || this.partial.get(key), `${key}: continues a list that was not begun`);
    this.partial.set(key, !m.last);
  }

  agents(m: Extract<FromCore, { t: "tree" | "node" | "node_gone" }>): void {
    const key = JSON.stringify([m.env, m.thread]);
    assert.ok(this.views.has(key), `${m.t}: the thread is not open`);
    let tree = this.trees.get(key);
    assert.ok(tree, `${m.t}: nobody asked for the agents`);
    if (m.t === "tree") {
      this.part(`tree ${key}`, m);
      if (m.first) this.trees.set(key, (tree = new Map()));
      for (const n of m.items) {
        assert.ok(!tree.has(n.id), "an agent twice");
        tree.set(n.id, n.under);
      }
      assert.ok(tree.size <= LIMITS.nodes, "too many agents");
      if (!m.last) return;
    }
    if (m.t === "node") tree.set(m.item.id, m.item.under);
    if (m.t === "node_gone") assert.ok(tree.delete(m.id), "removes an agent that is not there");
    for (const id of tree.keys()) {
      const seen = new Set<string>();
      for (let up: string | undefined = id; up !== undefined; up = tree.get(up)) {
        assert.ok(tree.has(up), "under an agent that is not there");
        assert.ok(!seen.has(up), "an agent is under itself");
        seen.add(up);
      }
    }
  }

  take(m: FromUi | FromCore): void {
    if (m.t === "agents") {
      const key = JSON.stringify([m.env, m.thread]);
      if (m.on) this.trees.set(key, new Map());
      else this.trees.delete(key);
    }
    if (senderOf(m.t) === "ui") return;
    if (m.t === "envs") this.envs = new Set(m.items.map((e) => e.id));
    if (m.t === "env") this.envs.add(m.item.id);
    if (m.t === "env_gone") this.envs.delete(m.id);
    // Pairing names a machine just before announcing it.
    if ("env" in m && m.env !== undefined && m.t !== "pairing") assert.ok(this.envs.has(m.env), `${m.t}: machine not announced`);
    if (m.t === "threads" || m.t === "thread") {
      if (m.t === "threads") this.part(`threads ${m.env}`, m);
      for (const row of m.t === "threads" ? m.items : [m.item]) {
        const key = JSON.stringify([m.env, row.id]);
        assert.ok(row.rev >= (this.revs.get(key) ?? 0), "rev went down");
        this.revs.set(key, row.rev);
      }
    }
    if (m.t === "view") {
      const key = JSON.stringify([m.env, m.thread]);
      if (m.state !== "closed" && m.state !== "gone") this.views.add(key);
      else for (const held of [this.views, this.trees]) held.delete(key);
    }
    if (m.t === "lineage") {
      assert.ok(this.views.has(JSON.stringify([m.env, m.thread])), "lineage of a thread that is not open");
      const above = (m.up ?? []).map((a) => JSON.stringify([a.env, a.thread]));
      assert.equal(new Set([...above, JSON.stringify([m.env, m.thread])]).size, above.length + 1, "a thread is above itself");
      assert.ok(m.row === undefined || (m.row.id === m.thread && !this.revs.has(JSON.stringify([m.env, m.thread]))), "row: of another thread, or one its machine lists");
    }
    if (m.t === "tree" || m.t === "node" || m.t === "node_gone") this.agents(m);
    if (m.t !== "items" && m.t !== "item" && m.t !== "item_gone" && m.t !== "append") return;
    const key = JSON.stringify([m.env, m.thread]);
    if (m.t === "items") {
      this.part(`items ${key}`, m);
      if (m.first) this.held.set(key, new Map());
    }
    const held = this.held.get(key);
    assert.ok(held, `${m.t} before items`);
    if (m.t === "items") for (const i of m.items) held.set(i.id, size(i.text ?? ""));
    if (m.t === "item") {
      assert.ok(m.after === "" || held.has(m.after), "follows an item that is not there");
      held.set(m.item.id, size(m.item.text ?? ""));
    }
    if (m.t === "item_gone") assert.ok(held.delete(m.id), "removes an item that is not there");
    if (m.t === "append") {
      assert.equal(m.at, held.get(m.id), "append does not continue the text");
      held.set(m.id, m.at + size(m.text));
    }
  }
}

for (const name of sessions) {
  test(`session: ${name}`, () => {
    const replay = new Replay();
    lines(name).forEach((line, i) => {
      try {
        replay.take(parse(line, "strict"));
      } catch (e) {
        throw new Error(`line ${i + 1}: ${(e as Error).message}`);
      }
    });
    for (const [key, open] of replay.partial) assert.equal(open, false, `${key}: never completed`);
  });
}

test("no fixture file is left unchecked", () => {
  const found = readdirSync(new URL("protocol/", fixtures)).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6));
  assert.deepEqual(found.sort(), [...sessions, "unknown", "invalid"].sort());
});

test("a newer peer: unknown messages are named, unknown words and keys are accepted, neither is strict", () => {
  const unknown: string[] = [];
  for (const line of lines("unknown")) {
    const from: Sender = senderOf(JSON.parse(line).t) ?? "core";
    const got = parseLine(from, line);
    if (!got.ok) assert.ok("unknown" in got && unknown.push(got.unknown), "error" in got ? got.error : "");
  }
  assert.deepEqual(unknown, ["hologram", "gesture"]);
  assert.ok(lines("unknown").some((l) => !parseLine(senderOf(JSON.parse(l).t) ?? "core", l, "strict").ok));
});

test("invalid lines are refused for the stated reason, which never quotes a value", () => {
  for (const l of lines("invalid")) {
    const { from, error, line } = JSON.parse(l) as { from: Sender; error: string; line: string };
    assert.deepEqual(parseLine(from, line, "strict"), { ok: false, error });
  }
  const got = parseLine("ui", JSON.stringify({ t: "pair", u: "p", url: ["https://t3.example/pair#EXAMPLE"] }));
  assert.deepEqual(got, { ok: false, error: "pair.url: not a string" });
});

test("every request T3 can make has its thread, and each approval shows all it asks", () => {
  const all = lines("requests").map((l) => parse(l, "strict"));
  const asks = all.flatMap((m) => (m.t === "asks" ? m.items : []));
  const threads = new Set(all.flatMap((m) => (m.t === "threads" ? m.items.map((r) => r.id) : [])));
  const files = readdirSync(new URL("t3/requests/", fixtures)).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 29);
  for (const f of files) {
    const { type, thread = [] } = JSON.parse(read(`t3/requests/${f}`));
    assert.ok(threads.has(`thread-${type}`), type);
    for (const { event } of thread) {
      const p = event.payload;
      if (p.type !== "approval_request") continue;
      const ask = asks.find((a) => a.id === p.requestId);
      assert.ok(ask, type);
      assert.ok(ask.text?.startsWith(p.prompt), type);
      assert.deepEqual(ask.options?.map((o) => o.id), p.options.map((o: { decision: string }) => o.decision));
    }
  }
  assert.ok(asks.every((a) => a.can.length === 0), "milestone 2 answers nothing");
  const refused = new Set(all.flatMap((m) => (m.t === "ack" && m.reason === "read_only" ? [m.u] : [])));
  for (const m of all) if (m.t === "do") assert.ok(refused.has(m.u), `${m.op} was not refused`);
});

test("the line limits hold in both directions, and what is encoded parses", () => {
  const ping = encodeLine("ui", { t: "ping", n: 1 });
  assert.equal(ping, '{"t":"ping","n":1}\n');
  const pad = (n: number): string => `{"t":"ping","n":1${" ".repeat(n - 19)}}`;
  assert.equal(parseLine("ui", pad(LIMITS.uiLine)).ok, true);
  assert.deepEqual(parseLine("ui", pad(LIMITS.uiLine + 1)), { ok: false, error: "line: too long" });
  assert.throws(() => encodeLine("core", { t: "pong", n: -1 }), /pong\.n/);
});
