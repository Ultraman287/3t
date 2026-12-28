/** Makes values fit a line, and turns what the protocol would reject into something that can still be shown. */
import type { Row } from "./backend.ts";
import { type Ask, check, type Env, type Item, LIMITS } from "./protocol.ts";
import { byteLength, clean, keepEnd, keepStart, oneLine } from "./text.ts";

/** Room for the message around a list or an item. */
export const PART = LIMITS.coreLine - 8 * 1024;

const sizeOf = (value: unknown): number => byteLength(JSON.stringify(value));

/** Cuts an item to the protocol's limits. JSON escapes can blow text up sixfold, so the finished size decides. */
export function fitItem(item: Item, textMax: number = LIMITS.text): Item {
  const out: Record<string, unknown> = { ...item };
  const whole: Record<string, string> = {};
  for (const key of ["text", "detail", "result"]) if (typeof out[key] === "string") whole[key] = out[key] as string;
  for (let max = textMax; ; max = Math.floor(max / 2)) {
    for (const [key, value] of Object.entries(whole)) {
      const { text, cut } = keepEnd(value, max);
      out[key] = text;
      if (cut === 0) continue;
      if (key === "text") out.cut = cut;
      else if (item.kind === "tool") out.more = true;
    }
    if (max < 1024 || sizeOf(out) <= PART) return out as Item;
  }
}

/** The item, or a plain one in its place. A mistake in one entry must neither hide it nor stop the thread. */
export function showable(item: Item, log: (line: string) => void): Item {
  const checked = check("core", { t: "item", env: "e", thread: "t", after: "", item }, "strict");
  if (checked.ok) return item;
  log(`item: ${"error" in checked ? checked.error : "unknown"}`);
  const { id, at_ms, title, kind } = item as Item & { title?: string };
  return {
    kind: "other", type: String(kind), id: keepStart(clean(String(id)), LIMITS.id),
    at_ms: Number.isSafeInteger(at_ms) && at_ms >= 0 ? at_ms : 0,
    title: oneLine(title || `${String(kind)}: this entry cannot be shown`, LIMITS.short),
  };
}

/** Without its id a machine could be shown but not chosen, so it is counted instead. */
export const isShowableEnv = (env: Env): boolean => check("core", { t: "env", item: env }, "strict").ok;

export function showableRow(row: Row, log: (line: string) => void): Row | null {
  const checked = check("core", { t: "thread", env: "e", item: { ...row, rev: 1 } }, "strict");
  if (checked.ok) return row;
  log(`row: ${"error" in checked ? checked.error : "unknown"}`);
  const plain: Row = {
    id: row.id, title: oneLine(String(row.title ?? ""), LIMITS.short), project: "unknown", section: "active",
    status: "other", reason: "This row cannot be shown in full", updated_ms: 0,
  };
  return check("core", { t: "thread", env: "e", item: { ...plain, rev: 1 } }, "strict").ok ? plain : null;
}

/** What waits goes first, then the newest that are over. Of those the timeline has an entry anyway. */
export function pickAsks(asks: readonly Ask[]): readonly Ask[] {
  if (asks.length <= LIMITS.asks) return asks;
  const waiting = asks.filter((a) => a.state === "pending").slice(-LIMITS.asks);
  const room = LIMITS.asks - waiting.length;
  const kept = new Set([...waiting, ...(room > 0 ? asks.filter((a) => a.state !== "pending").slice(-room) : [])]);
  return asks.filter((a) => kept.has(a));
}

/** A request that does not fit is shown as far as it goes and marked: it must never be answered from here. */
export function fitAsk(ask: Ask, log: (line: string) => void): Ask {
  const fits = (a: Ask): string | null => {
    const checked = check("core", { t: "ask", env: "e", thread: "", item: a }, "strict");
    return checked.ok ? (sizeOf(a) <= PART ? null : "too large") : "error" in checked ? checked.error : "unknown";
  };
  const wrong = fits(ask);
  if (wrong === null) return ask;
  log(`ask: ${wrong}`);
  const { options: _o, questions: _q, fields: _f, ...rest } = ask;
  const lasting = rest.why !== undefined && rest.why !== "read_only";
  const partial: Ask = {
    ...rest, title: oneLine(rest.title, LIMITS.short), complete: false, can: [], why: lasting ? rest.why! : "incomplete",
    why_text: "Too long to show here. Open this thread in T3",
    ...(rest.text === undefined ? {} : { text: keepStart(clean(rest.text), 32 * 1024) }),
  };
  if (fits(partial) === null) return partial;
  return {
    id: ask.id, kind: ask.kind, state: ask.state, created_ms: ask.created_ms, title: oneLine(ask.title, 256) || ask.kind,
    complete: false, digest: ask.digest, can: [], why: partial.why!,
  };
}

/** Splits a list so that every part fits a line. An empty list is one empty part. */
export function parts<T>(items: readonly T[]): T[][] {
  const out: T[][] = [[]];
  let used = 0;
  for (const item of items) {
    const n = sizeOf(item) + 1;
    if (used + n > PART && out.at(-1)!.length > 0) {
      out.push([]);
      used = 0;
    }
    out.at(-1)!.push(item);
    used += n;
  }
  return out;
}
