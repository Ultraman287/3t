/** Text as the protocol wants it: valid UTF-8, no NUL, bounded in bytes, never cut inside a character. */
import { createHash } from "node:crypto";

export const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

/** NUL would end the string in C, and half a surrogate pair is not UTF-8. */
export const clean = (s: string): string => s.toWellFormed().replaceAll("\0", "\uFFFD");

const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** The longest end of `s` within `max` bytes. */
export function keepEnd(s: string, max: number): { text: string; cut: number } {
  const total = byteLength(s);
  if (total <= max) return { text: s, cut: 0 };
  const bytes = Buffer.from(s, "utf8");
  let from = total - max;
  // 10xxxxxx continues a character that began before the cut.
  while (from < total && (bytes[from]! & 0xc0) === 0x80) from++;
  return { text: bytes.toString("utf8", from), cut: from };
}

/** The start of `s` within `max` bytes, marked with an ellipsis when shortened. For names and titles. */
export function keepStart(s: string, max: number): string {
  // A UTF-16 unit is at most three bytes, so most text needs no measuring.
  if (s.length * 3 <= max || byteLength(s) <= max) return s;
  const bytes = Buffer.from(s, "utf8");
  let end = max - 3;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return `${bytes.toString("utf8", 0, end)}\u2026`;
}

/**
 * An id within the protocol's limit. T3 nests ids in ids, so some are longer. Such an id gets a digest in place of its end
 * and is therefore still the same for the same entry, and different for different ones.
 */
export function shortId(id: string, max = 256): string {
  const plain = clean(id);
  if (plain === id && (id.length * 3 <= max || byteLength(id) <= max)) return id;
  const digest = createHash("sha256").update(id).digest("hex").slice(0, 32);
  return `${Buffer.from(plain, "utf8").toString("latin1", 0, max - 100).replace(/[^\x20-\x7e]/g, "_")}.${digest}`;
}

/** One line for a row or a title. */
export const oneLine = (s: string, max: number): string => keepStart(clean(s).replace(/\s+/g, " ").trim(), max);

/** A text that is still growing may end in the first half of a surrogate pair; the other half comes with the next piece. */
export function wholeCharacters(s: string): string {
  const last = s.charCodeAt(s.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? s.slice(0, -1) : s;
}

/** Whether `s` can be split before unit `at` without tearing a character. */
export const canSplit = (s: string, at: number): boolean => !isLow(s.charCodeAt(at));
