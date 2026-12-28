/**
 * What the wearer asked for, from the press to the end. The rules are in docs/PROTOCOL.md, section 7.
 *
 * One record per action, on the disk before anything leaves. Its commands are stored as the exact bytes, so that sending
 * again can only repeat the same command, which T3 then does once. After a time nothing is sent again: the core only looks
 * whether T3 has it. What is called refused is certain, is on the disk before it is said, and is never sent afterwards.
 *
 * This file knows nothing of T3. `t3/act.ts` makes the commands, sends them and looks.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, truncateSync, writeSync } from "node:fs";
import { join } from "node:path";
import { privateDir, readPrivate, writePrivate } from "./files.ts";
import type { Log } from "./log.ts";
import type { Do, FromCore } from "./protocol.ts";

export type Ack = Omit<Extract<FromCore, { t: "ack" }>, "t">;
export type Reason = NonNullable<Ack["reason"]>;

// ------------------------------------------------------------------------------------------------------- who may be sent to

/** The start option --act: nothing, everything, or some threads by id. `new` allows starting threads. */
export class Allowed {
  readonly on: boolean;
  readonly launch: boolean;
  #all: boolean;
  #ids: ReadonlySet<string>;

  private constructor(all: boolean, ids: readonly string[]) {
    this.#all = all;
    this.#ids = new Set(ids);
    this.on = all || ids.length > 0;
    this.launch = all || this.#ids.has("new");
  }

  static none = new Allowed(false, []);

  /** Undefined when the option cannot be understood: then nothing may start, least of all with more rights than meant. */
  static parse(option: string): Allowed | undefined {
    if (option === "none") return Allowed.none;
    if (option === "all") return new Allowed(true, []);
    const ids = /^thread:(.+)$/s.exec(option)?.[1]?.split(",");
    return ids === undefined || ids.some((id) => id === "" || id !== id.trim()) ? undefined : new Allowed(false, ids);
  }

  /** `id`, or `machine/id`. */
  thread(env: string, id: string): boolean {
    return this.#all || (id !== "new" && this.#ids.has(id)) || this.#ids.has(`${env}/${id}`);
  }
}

// ----------------------------------------------------------------------------------------------------------------- records

/** One command, ready to be sent as often as needed. */
export interface Step {
  /** `picture` uploads a file for the steps after it. It is done before anything is said, and leaves nothing in the thread. */
  call: "dispatch" | "launch" | "picture";
  body: string;
}

/** How to find it again in T3. `watch` is false for what has nothing to deliver. */
export interface Mark {
  is: "message" | "answer" | "dismiss" | "stop" | "queue" | "launch" | "value";
  /** T3's thread, which for a subagent's request is not the one shown. */
  thread: string;
  /** The message, request or run. For a value its name. */
  id: string;
  want?: string;
  was?: string;
}

export interface Prepared {
  /** Two open actions never share one: the request, run or plan that they are about. Empty for none. */
  key: string;
  steps: Step[];
  mark: Mark;
  watch: boolean;
  /** For how long after the press the same bytes may be sent again. */
  windowMs: number;
  /** The thread it starts. */
  makes?: string;
  /** The machine it goes to, when that is not the one of the thread shown. */
  env?: string;
}

export interface Act extends Omit<Prepared, "makes" | "env"> {
  u: string;
  at_ms: number;
  /** Where it goes to. `mark.thread` is a thread there; `thread` is the one that was shown. */
  env: string;
  thread: string;
  op: string;
  /** Digest of what was asked, to tell a repetition from another action under the same `u`. */
  same: string;
  /** Commands that T3 has confirmed. */
  done: number;
  state: Ack["state"];
  reason?: Reason;
  text?: string;
  makes?: string;
  /** The time for sending it has passed once. It stays so, also when a clock is set back afterwards. */
  late?: boolean;
  /** Nothing more will be done or looked for. */
  over: boolean;
}

export class Refusal extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, text: string) {
    super(text);
    this.reason = reason;
  }
}

/** Stored as lines that are only ever added. A later line for the same `u` holds what changed. */
export class Journal {
  readonly acts = new Map<string, Act>();
  /** Part of it could not be read, so an unknown `u` may have been sent after all. */
  readonly damaged: boolean;
  #path: string;

  constructor(dir: string) {
    this.#path = join(privateDir(dir), "acts.jsonl");
    const held = readPrivate(this.#path) ?? "";
    // The last line without its end was being written when the power went. It is written before anything is sent.
    const lines = held.split("\n").slice(0, -1);
    let damaged = false;
    for (const line of lines) {
      try {
        const { u, ...change } = JSON.parse(line) as Partial<Act> & { u: string };
        if ("damaged" in change) damaged = true;
        else if (this.acts.has(u) || change.state !== undefined && change.at_ms !== undefined) this.acts.set(u, { ...this.acts.get(u), u, ...change } as Act);
        else damaged = true;
      } catch {
        damaged = true;
      }
    }
    this.damaged = damaged;
    this.#compact(held, damaged);
  }

  /** What is over keeps its end for good, but not what was said. */
  #compact(held: string, damaged: boolean): void {
    for (const [u, act] of this.acts) if (act.over) this.acts.set(u, { ...act, steps: [], mark: { ...act.mark, want: "", was: "" } });
    const kept = [...(damaged ? ['{"u":"","damaged":true}'] : []), ...[...this.acts.values()].map((a) => JSON.stringify(a))].map((l) => `${l}\n`).join("");
    if (kept === held && held !== "") return;
    try {
      writePrivate(this.#path, kept);
    } catch {
      // A full disk. What is there still counts, without the half line, which the next one would otherwise continue.
      if (held !== "" && !held.endsWith("\n")) truncateSync(this.#path, Buffer.byteLength(held.slice(0, held.lastIndexOf("\n") + 1)));
    }
  }

  /** On the disk when it returns. When it throws, nothing of it is there. */
  add(change: Partial<Act> & { u: string }): void {
    const fd = openSync(this.#path, "a", 0o600);
    try {
      const { size } = fstatSync(fd);
      try {
        const line = Buffer.from(`${JSON.stringify(change)}\n`);
        for (let at = 0; at < line.length; ) at += writeSync(fd, line, at);
        fsyncSync(fd);
      } catch (e) {
        ftruncateSync(fd, size);
        throw e;
      }
    } finally {
      closeSync(fd);
    }
  }
}

// ----------------------------------------------------------------------------------------------------------------- sending

/**
 * What came of one sending. Only `refused` and `superseded` say that T3 did not do it. `vague` is an error of T3 itself,
 * which can follow a command that it has stored. `rest` replaces the steps after this one: they name what this one made.
 */
export type Sent = { is: "ok"; rest?: Step[] } | { is: "refused"; reason: Reason; text: string } | { is: "superseded"; text: string } | { is: "lost" } | { is: "vague"; text: string };
/**
 * What T3 holds. `absent` is a certain no, `here` a yes, `delivered` a yes that has reached the agent, `failed` a yes that
 * has not, `other` that something else came first, `unclear` that T3 did not say.
 */
export type Look = { is: "absent" | "here" | "delivered" | "unclear"; text?: string } | { is: "failed" | "other"; text: string };

export interface Hands {
  online(env: string): boolean;
  /** Whether this start of the core may still send there. */
  may(act: Act): boolean;
  /** Throws a Refusal. */
  prepare(d: Do): Prepared;
  send(env: string, step: Step, rest: readonly Step[]): Promise<Sent>;
  look(act: Act): Promise<Look>;
}

export interface Times {
  /** Without an answer for this long it is called unknown, while the core goes on waiting. */
  late: number;
  /** Between two tries or looks, growing up to `far`. */
  near: number;
  far: number;
  /** T3 may still be working on what was sent before: two looks this far apart make sure that it is not there. */
  sure: number;
  /** For how long after the press the core looks whether it arrived. */
  watch: number;
  give_up: number;
}
const TIMES: Times = { late: 10_000, near: 400, far: 20_000, sure: 5_000, watch: 15 * 60_000, give_up: 24 * 3_600_000 };

const AWAY = "This machine is away. Not sure whether it arrived";
const SLOW = "T3 has not answered yet";
/** So many errors of T3 in a row are its answer, once a look shows that nothing arrived. */
const VAGUE_TRIES = 3;
const LOOKING = "Not sure whether it arrived. Looking";

const sameness = (d: Do): string => createHash("sha256").update(JSON.stringify([d.env, d.thread, d.op, sorted(d.args)])).digest("hex").slice(0, 32);
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v;

export class Acts {
  #journal: Journal;
  #hands: Hands;
  #tell: (ack: Ack) => void;
  #log: Log;
  #times: Times;
  /** Refused before there was a record. Told again if asked again. */
  #turnedAway = new Map<string, Ack>();
  #closed = false;
  #sleeping = new Set<() => void>();

  constructor(dir: string, hands: Hands, tell: (ack: Ack) => void, log: Log, times: Partial<Times> = {}) {
    this.#journal = new Journal(dir);
    if (this.#journal.damaged) log("actions: part of the record cannot be read");
    this.#hands = hands;
    this.#tell = tell;
    this.#log = log;
    this.#times = { ...TIMES, ...times };
    for (const act of this.#journal.acts.values()) if (!act.over) void this.#drive(act, true);
  }

  close(): void {
    this.#closed = true;
    this.wake();
  }

  /** A machine is back, or the core stops. */
  wake(): void {
    for (const f of this.#sleeping) f();
  }

  query(u: string): Ack {
    const act = this.#journal.acts.get(u);
    if (act !== undefined) return ackOf(act);
    const refused = this.#turnedAway.get(u);
    if (refused !== undefined) return refused;
    if (this.#journal.damaged) return { u, state: "unknown", text: "The record of what was sent is damaged. Look in the thread" };
    return { u, state: "refused", reason: "never_seen", text: "This was never sent" };
  }

  /** Answers through `tell`. The same `u` again only reports. */
  take(d: Do): void {
    const { u } = d;
    const known = this.#journal.acts.get(u);
    if (known !== undefined) {
      if (known.same === sameness(d)) return this.#tell(ackOf(known));
      this.#log("actions: one number for two actions, the second is not sent");
      return this.#tell({ ...ackOf(known), text: "This number belongs to an earlier action. The new one was not sent" });
    }
    if (this.#turnedAway.has(u)) return this.#tell(this.#turnedAway.get(u)!);
    let act: Act;
    try {
      const prepared = this.#hands.prepare(d);
      if (prepared.key !== "" && this.#busy(prepared.env ?? d.env, prepared.key)) throw new Refusal("already_sent", "This was already sent, and the answer is not here yet");
      act = { u, at_ms: Date.now(), env: d.env, thread: d.thread, op: d.op, same: sameness(d), ...prepared, done: 0, state: "sent", over: false };
      try {
        this.#journal.add(act);
      } catch {
        throw new Refusal("cannot_store", "Not sent: the headset cannot store it. Is its disk full?");
      }
    } catch (e) {
      if (!(e instanceof Refusal)) this.#log(`actions: ${(e as Error).name} while preparing ${d.op}`);
      const refusal = e instanceof Refusal ? e : new Refusal("other", "Not sent: this app could not make the command");
      const ack: Ack = { u, state: "refused", reason: refusal.reason, text: refusal.message };
      this.#turnedAway.set(u, ack);
      if (this.#turnedAway.size > 200) this.#turnedAway.delete(this.#turnedAway.keys().next().value!);
      return this.#tell(ack);
    }
    this.#journal.acts.set(u, act);
    this.#tell(ackOf(act));
    void this.#drive(act, false);
  }

  #busy(env: string, key: string): boolean {
    for (const a of this.#journal.acts.values()) if (!a.over && a.key === key && a.env === env && (a.state === "sent" || a.state === "unknown")) return true;
    return false;
  }

  /**
   * Notes a new state and tells it. False when an end could not be stored: then it is not told as one, because after a
   * crash the core would not know that it is over.
   */
  #become(act: Act, change: Change): boolean {
    const { reason, text, ...rest } = change;
    const next: Partial<Act> = { ...rest };
    if (change.state !== undefined) Object.assign(next, { reason, text });
    if (Object.entries(next).every(([k, v]) => act[k as keyof Act] === v)) return true;
    try {
      // `undefined` would not be written, and the old reason would come back with the next start.
      this.#journal.add({ u: act.u, ...next, ...(change.state === undefined ? {} : { reason: reason ?? null, text: text ?? "" }) } as Partial<Act> & { u: string });
    } catch {
      this.#log("actions: the record cannot be written");
      if (next.over === true) {
        this.#tell({ ...ackOf(act), state: "unknown", text: LOOKING });
        return false;
      }
    }
    Object.assign(act, next);
    if (change.state !== undefined) {
      this.#log(`action ${act.op}: ${act.state}${act.reason ? ` (${act.reason})` : ""}`);
      this.#tell(ackOf(act));
    }
    return true;
  }

  async #drive(act: Act, restarted: boolean): Promise<void> {
    const t = this.#times;
    let tries = 0;
    let absent = 0;
    const vague: string[] = [];
    const pause = (ms = Math.min(t.far, t.near * 1.6 ** tries++)): Promise<void> => this.#sleep(ms);
    const unsure = (text: string): void => void (act.state !== "recorded" && this.#become(act, { state: "unknown", text }));
    // A value that T3 was given a moment ago may have been changed again by somebody. The same holds after any first try.
    let lookFirst = restarted && act.mark.is === "value";
    // The clock on the wall can be set back, and the other one stands still while the headset sleeps. The later one counts.
    const [from, then] = [performance.now(), Date.now() - act.at_ms];
    while (!this.#closed && !act.over) {
      const age = Math.max(Date.now() - act.at_ms, then + performance.now() - from);
      // Made in the future: the clock was set back since, and nobody knows by how much.
      if (!act.late && act.done < act.steps.length && (age >= act.windowMs || (restarted && then < 0))) this.#become(act, { late: true });
      if (age > t.give_up) return void this.#become(act, { over: true });
      if (!this.#hands.online(act.env)) {
        if (restarted || age > t.late) unsure(AWAY);
        tries = 0;
        await pause(t.far);
        continue;
      }
      if (act.done < act.steps.length && !act.late && !lookFirst && this.#hands.may(act)) {
        if (!(await this.#send(act, unsure, vague))) await pause();
        lookFirst = act.mark.is === "value" || vague.length >= VAGUE_TRIES;
        continue;
      }
      const seen = await this.#hands.look(act).catch((): Look => ({ is: "unclear" }));
      if (this.#closed) return;
      const recorded = act.done >= act.steps.length;
      if (seen.is !== "absent") absent = 0;
      if (seen.is === "delivered") this.#become(act, { state: "delivered", text: seen.text, done: act.steps.length, over: true });
      else if (seen.is === "failed") this.#become(act, { state: "unknown", reason: "failed_delivery", text: seen.text, done: act.steps.length, over: true });
      else if (seen.is === "other") this.#become(act, { state: "superseded", text: seen.text, over: true });
      else if (seen.is === "here") {
        const over = !act.watch || age > t.watch;
        this.#become(act, { state: "recorded", text: seen.text, done: act.steps.length, over });
      } else if (recorded && age > t.watch) this.#become(act, { over: true });
      else if (!recorded && seen.is === "absent") {
        lookFirst = false;
        if (vague.length >= VAGUE_TRIES) {
          this.#become(act, { state: "refused", reason: "t3", text: vague.at(-1)!, over: true });
          if (!act.over) await pause();
          continue;
        }
        const mayStill = !act.late && this.#hands.may(act);
        if (mayStill) continue;
        if (++absent >= 2) this.#become(act, { state: "refused", reason: "not_applied", text: "It did not reach T3, and is not sent any more", over: true });
        else unsure(LOOKING);
        // Not to be cut short: the time is what makes the second look mean something.
        const until = Date.now() + t.sure;
        while (!act.over && !this.#closed && Date.now() < until) await this.#sleep(until - Date.now());
        continue;
      } else if (!recorded) unsure(LOOKING);
      if (!act.over) await pause();
    }
  }

  /** One sending of the next command. False when there is reason to wait before the next step. */
  async #send(act: Act, unsure: (text: string) => void, vague: string[]): Promise<boolean> {
    const late = setTimeout(() => unsure(SLOW), this.#times.late);
    const sent = await this.#hands.send(act.env, act.steps[act.done]!, act.steps.slice(act.done + 1)).catch((): Sent => ({ is: "lost" }));
    clearTimeout(late);
    if (this.#closed) return false;
    if (sent.is === "ok") {
      const done = act.done + 1;
      const steps = sent.rest && [...act.steps.slice(0, done), ...sent.rest];
      return this.#become(act, done < act.steps.length ? { done, ...(steps && { steps }) } : { done, state: "recorded", over: !act.watch });
    }
    if (sent.is === "vague") vague.push(sent.text);
    if (sent.is === "lost" || sent.is === "vague") {
      unsure(LOOKING);
      return false;
    }
    const before = act.done > (act.steps[0]!.call === "picture" ? 1 : 0) ? "Plan mode is off now, but the message was not sent. " : "";
    if (sent.is === "superseded") return this.#become(act, { state: "superseded", text: before + sent.text, over: true });
    return this.#become(act, { state: "refused", reason: sent.reason, text: before + sent.text, over: true });
  }

  #sleep(ms: number): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise((done) => {
      const end = (): void => {
        clearTimeout(timer);
        this.#sleeping.delete(end);
        done();
      };
      const timer = setTimeout(end, ms);
      this.#sleeping.add(end);
    });
  }
}

type Change = Partial<Omit<Act, "text">> & { text?: string | undefined };

const ackOf = (a: Act): Ack => ({
  u: a.u, state: a.state, ...(a.reason ? { reason: a.reason } : {}), ...(a.text ? { text: a.text } : {}), ...(a.makes && (a.state === "recorded" || a.state === "delivered") ? { thread: a.makes } : {}),
});
