/** Server browser tabs as items. T3 keeps them beside the timeline; here each stands where the thread was when it was seen first. */
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { type Item, LIMITS } from "../protocol.ts";
import { clean, shortId } from "../text.ts";
import { defined, short } from "./item.ts";

export interface Tab {
  session: PreviewSessionSnapshot;
  firstSeenMs: number;
  /** Set when the core can fetch a picture. */
  ref?: string;
}

export function mapTab({ session, firstSeenMs, ref }: Tab): Item {
  const nav = session.navStatus;
  const url = "url" in nav ? clean(nav.url) : undefined;
  return defined<Item>({
    kind: "browser", id: shortId(`tab:${session.tabId}`), at_ms: firstSeenMs, tab: shortId(session.tabId), title: short("title" in nav ? nav.title || nav.url : "") || "New tab",
    // A cut address would be another address; its start is still in the title.
    url: url !== undefined && Buffer.byteLength(url) <= LIMITS.url ? url : undefined, ref,
    live: ref === undefined ? undefined : true, state: nav._tag === "LoadFailed" ? "failed" : nav._tag === "Loading" ? "running" : undefined,
  });
}

/** Puts what has no place in T3's timeline where its time says. */
export function placeByTime(items: readonly Item[], others: readonly Item[]): readonly Item[] {
  if (others.length === 0) return items;
  const out = [...items];
  for (const other of others) {
    const after = out.findLastIndex((i) => i.at_ms <= other.at_ms);
    out.splice(after + 1, 0, other);
  }
  return out;
}
