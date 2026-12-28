/**
 * What comes from a server, before T3's client-runtime reads it: bounded, because a server may send without end, and
 * searched for entries of a kind this version of T3 does not have, because T3's decoder removes those without a word.
 */
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { asText, defined, short } from "../map/item.ts";
import type { Item } from "../protocol.ts";
import { shortId } from "../text.ts";

/** Descriptors, tokens and refusals are small. Lists and threads are not, but T3 sends long ones in pages. */
const SMALL = 1024 * 1024;
const LARGE = 64 * 1024 * 1024;
const THREAD = /^\/api\/orchestration\/threads\/([^/]+)\/(?:bounded|history)$/;

type Fetch = typeof globalThis.fetch;

/** `fetch` for T3's client-runtime. Too long an answer breaks off as a lost connection would. */
export function boundedFetch(heard: Unknowns, fetchFn: Fetch = globalThis.fetch, limits = { small: SMALL, large: LARGE }): Fetch {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (response.body === null) return response;
    const url = new URL(input instanceof Request ? input.url : input);
    const max = url.pathname.startsWith("/api/orchestration/") ? limits.large : limits.small;
    const thread = response.ok ? THREAD.exec(url.pathname)?.[1] : undefined;
    const parts: Uint8Array[] = [];
    let size = 0;
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(part, out) {
          size += part.length;
          if (size > max) return out.error(new TypeError("The answer is too long"));
          if (thread !== undefined) parts.push(part);
          out.enqueue(part);
        },
        flush() {
          if (thread !== undefined) heard.read(url.host, Buffer.concat(parts).toString("utf8"), decodeURIComponent(thread));
        },
      }),
    );
    return new Response(counted, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

const KNOWN = new Set<string>(OrchestrationV2TurnItem.members.map((m) => m.fields.type.literal));
const PER_THREAD = 100;
const THREADS = 50;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Entries of kinds that only a later T3 knows, by server and thread. */
export class Unknowns {
  #found = new Map<string, Map<string, Item>>();
  #changed: () => void;

  constructor(changed: () => void) {
    this.#changed = changed;
  }

  of(host: string, thread: string): Item[] {
    return [...(this.#found.get(`${host} ${thread}`)?.values() ?? [])];
  }

  /** `text` is a body or socket message with thread entries. Anything else in it is passed over. */
  read(host: string, text: string, thread?: string): void {
    // Most messages have no entries, and reading them twice would be waste.
    if (thread === undefined && !text.includes('"turn-item.updated"') && !text.includes('"visibleTurnItems"')) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    let found = false;
    const add = (raw: unknown, where: string | undefined, ids: readonly unknown[]): void => {
      if (!isObject(raw) || typeof raw.type !== "string" || KNOWN.has(raw.type)) return;
      const id = named(raw.id, ids);
      const at = where ?? named(raw.threadId, ids);
      if (id === undefined || at === undefined) return;
      this.#keep(`${host} ${at}`, itemOf(raw, id, named(raw.runId, ids)));
      found = true;
    };
    const search = (v: unknown, where: string | undefined, ids: readonly unknown[], depth: number): void => {
      if (depth > 6) return;
      if (Array.isArray(v)) return v.forEach((x) => search(x, where, ids, depth + 1));
      if (!isObject(v)) return;
      const table = Array.isArray(v.ids) ? v.ids : ids;
      if (v.type === "turn-item.updated") return add(v.payload, where, table);
      const own = where ?? (isObject(v.thread) && Array.isArray(v.visibleTurnItems) ? named(v.thread.id, table) : undefined);
      const rows = v.visibleTurnItems ?? (thread === undefined ? undefined : v.items);
      if (Array.isArray(rows)) return rows.forEach((row) => isObject(row) && add(row.item, own, table));
      for (const key of ["values", "event", "snapshot", "projection"]) search(v[key], own, table, depth + 1);
    };
    search(value, thread, [], 0);
    if (found) this.#changed();
  }

  #keep(key: string, item: Item): void {
    const items = this.#found.get(key) ?? new Map<string, Item>();
    // The thread read last goes to the back, so that the first is the one to drop.
    this.#found.delete(key);
    this.#found.set(key, items);
    items.set(item.id, item);
    if (items.size > PER_THREAD) items.delete(items.keys().next().value!);
    if (this.#found.size > THREADS) this.#found.delete(this.#found.keys().next().value!);
  }
}

/** T3 may send ids as places in a table beside the records. */
function named(id: unknown, ids: readonly unknown[]): string | undefined {
  const own = typeof id === "number" ? ids[id] : id;
  return typeof own === "string" && own !== "" ? own : undefined;
}

function itemOf(raw: Json, id: string, run: string | undefined): Item {
  const { type, title, id: _id, threadId: _thread, runId: _run, startedAt, completedAt, updatedAt, ...rest } = raw;
  const time = [startedAt, completedAt, updatedAt].map((t) => (typeof t === "string" ? Date.parse(t) : NaN)).find((t) => t >= 0);
  return defined<Item>({
    kind: "other", id: shortId(id), at_ms: time ?? 0, turn: run === undefined ? undefined : shortId(run), type: short(String(type)) || "unknown",
    title: (typeof title === "string" && short(title)) || short(String(type)) || "Unknown entry", text: asText(rest),
  });
}
