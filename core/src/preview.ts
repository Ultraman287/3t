/** The last words of a thread as one plain line for its card. */
import { clean, oneLine } from "./text.ts";

const MAX_BYTES = 480;

/** Markdown to one plain line. Only the start matters, so a long text costs no more than a short one. */
export function plain(markdown: string): string {
  return clean(markdown.slice(0, 4_000))
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/[`*]|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first one or two sentences. */
export function summarise(markdown: string): string {
  const text = plain(markdown);
  const second = [...text.matchAll(/[.!?]["')\]]?(?=\s)/g)][1];
  return oneLine(second === undefined ? text : text.slice(0, second.index + second[0].length), MAX_BYTES);
}

export interface Listed {
  key: string;
  /** Changes when the thread has something new. */
  version: string;
  working: boolean;
  /** Its machine is away: the words it had stay, and nothing is read. */
  away?: boolean;
}

/** While a thread works its version changes all the time, so it is read again only this often. */
const WORKING_MS = 45_000;
const RETRY_MS = 60_000;
const AT_ONCE = 2;

/**
 * T3's list leaves the last message out, so the core reads it from each listed thread. The read is a plain request:
 * nobody is counted as a viewer and nothing is marked as seen.
 */
export class Previews {
  #read: (key: string) => Promise<string>;
  #changed: () => void;
  #known = new Map<string, { version: string; readAt: number; notBefore: number; text: string }>();
  #busy = new Set<string>();

  constructor(read: (key: string) => Promise<string>, changed: () => void) {
    this.#read = read;
    this.#changed = changed;
  }

  get(key: string): string | undefined {
    return this.#known.get(key)?.text || undefined;
  }

  /** Call with what is listed now, in order of interest, whenever it changes and now and then. */
  look(listed: readonly Listed[], now: number): void {
    const keys = new Set(listed.map((l) => l.key));
    for (const key of this.#known.keys()) if (!keys.has(key)) this.#known.delete(key);
    for (const { key, version, working, away } of listed) {
      if (away) continue;
      if (this.#busy.size >= AT_ONCE) return;
      const known = this.#known.get(key);
      if (this.#busy.has(key) || known?.version === version) continue;
      // A clock that was set back would otherwise keep the old words until it catches up.
      if (known !== undefined && now >= known.readAt && now < known.notBefore + (working ? WORKING_MS : 0)) continue;
      this.#busy.add(key);
      void this.#read(key)
        .then((text) => {
          this.#known.set(key, { version, readAt: now, notBefore: now, text });
          if (text !== (known?.text ?? "")) this.#changed();
        })
        .catch(() => {
          // Kept under a version that never matches, so that it is tried again, but not at once.
          this.#known.set(key, { version: "", readAt: now, notBefore: now + RETRY_MS, text: known?.text ?? "" });
        })
        .finally(() => this.#busy.delete(key));
    }
  }
}
