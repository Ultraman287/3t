/**
 * What the session needs from T3. `t3/client.ts` implements it with T3's client-runtime, `test/fake-backend.ts` in memory.
 *
 * Reads are synchronous and always give the present value. The backend only reports *that* something changed; the session
 * reads the value when the interface has room for it. That is what makes "latest value wins" hold without queues.
 */
import type { Ack } from "./acts.ts";
import type { Files } from "./diff.ts";
import type { Ask, Do, Env, FromCore, Item, Model, Node, Thread } from "./protocol.ts";

export type Row = Omit<Thread, "rev">;
export type Rows = { sync: "loading" | "live" | "cached"; items: readonly Row[] };

export interface ThreadView {
  state: "loading" | "live" | "cached" | "failed" | "gone";
  text?: string;
  /** T3 has items before the first of `items`. */
  hasOlder: boolean;
  /**
   * Everything held, oldest first. Texts are whole: the session cuts them. An unchanged item must be the same object as
   * before, so that a streaming answer does not cost a comparison of the whole thread.
   */
  items: readonly Item[];
  asks: readonly Ask[];
  /** What T3 thinks the wearer may say next. */
  next?: string;
}

type InThread<T extends "lineage" | "tree"> = Omit<Extract<FromCore, { t: T }>, "t" | "env" | "thread">;
/** Where an open thread comes from and how its agents stand. */
export type Lineage = Omit<InThread<"lineage">, "row"> & { row?: Row };
/** Its agents, each after the one above it. */
export type Agents = Pick<InThread<"tree">, "state" | "text" | "over_limit"> & { items: readonly Node[] };

export type Pairing = Omit<Extract<FromCore, { t: "pairing" }>, "t">;
/** Tailscale inside this app. */
export type Tail = Omit<Extract<FromCore, { t: "tailnet" }>, "t">;
export type Asset = Omit<Extract<FromCore, { t: "asset" }>, "t">;
/** A browser tab that is looked at, as it is now. */
export type Frame = Omit<Extract<FromCore, { t: "frame" }>, "t">;
export type Notice = Omit<Extract<FromCore, { t: "notice" }>, "t">;
export type Project = Extract<FromCore, { t: "projects" }>["items"][number];
export type FoundNow = Omit<Extract<FromCore, { t: "found" }>, "t">;
export type Detail = { ok: true; text: string } | { ok: false; reason: string };
/** What changed in the files, or why that is not known. */
export type Diff = ({ ok: true } & Files) | { ok: false; reason: string };
export type PullState = Omit<Extract<FromCore, { t: "pull_is" }>, "t" | "env" | "thread" | "repo" | "number">;
export type WakeReason = "worn" | "resumed" | "network";

export interface Changes {
  envs(): void;
  rows(env: string): void;
  asks(env: string): void;
  view(env: string, thread: string): void;
  /** Its lineage or its agents. */
  family(env: string, thread: string): void;
  asset(asset: Asset): void;
  frame(frame: Frame): void;
  pairing(step: Pairing): void;
  tailnet(): void;
  notice(notice: Notice): void;
  ack(ack: Ack): void;
  found(found: FoundNow): void;
}

export interface Backend {
  /** One listener: the core serves one interface at a time. */
  listen(changes: Changes | null): void;
  /** What happened before an interface was there to hear it. */
  news(): readonly Notice[];
  envs(): readonly Env[];
  rows(env: string): Rows;
  /** What waits for a person on a machine without belonging to one thread. */
  asks(env: string): readonly Ask[];
  /** Undefined unless the thread is open. */
  view(env: string, thread: string): ThreadView | undefined;
  open(env: string, thread: string): void;
  close(env: string, thread: string): void;
  /** Undefined unless the thread is open and known. It is made from what is there: nothing is asked for. */
  lineage(env: string, thread: string): Lineage | undefined;
  /** Whether the agents of an open thread are looked at. Only then T3 is asked for the finished ones; `true` again asks again after a failure. */
  look(env: string, thread: string, on: boolean): void;
  /** Undefined unless they are looked at. */
  agents(env: string, thread: string): Agents | undefined;
  /** Loads the page before the oldest item. Resolves when `view` has it, or there is none. */
  older(env: string, thread: string): Promise<void>;
  detail(env: string, thread: string, item: string): Promise<Detail>;
  /** Of the turn that ended with `item`, or of the whole thread. */
  diff(env: string, thread: string, item: string | undefined): Promise<Diff>;
  pull(env: string, thread: string, repo: string, number: number): Promise<PullState>;
  fetch(env: string, ref: string): void;
  /** Answers through `found`, at once and as machines answer. A new search ends the one before. */
  find(u: string, text: string): void;
  /** Looks at one browser tab until it is told to stop, another one is looked at, or the interface is gone. */
  watch(env: string, ref: string, on: boolean): void;
  pair(u: string, url: string): void;
  cancelPairing(u: string): void;
  /** Resolves when the login and cache are off the disk. */
  forget(env: string): Promise<void>;
  retry(env: string | undefined): void;
  wake(why: WakeReason): void;
  /** Whether anything may be sent at all. */
  readonly acts: boolean;
  projects(env: string): readonly Project[];
  models(env: string): readonly Model[];
  /** Answers through `ack`, now and whenever more is known. */
  act(d: Do): void;
  query(u: string): Ack;
  tailnet(): Tail;
  setTailnet(on: boolean): void;
}
