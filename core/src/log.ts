/**
 * One line per event on stderr, which the app keeps. Callers write fixed words, counts and names of errors only: never
 * a title, a text, an address, a link or an id that T3 gave out. T3's own log lines are not passed on for that reason.
 */
export type Log = (line: string) => void;

export const stderrLog: Log = (line) => void process.stderr.write(`${new Date().toISOString()} core: ${line.replace(/[\r\n]+/g, " ").slice(0, 300)}\n`);

/** What may be said about an unknown error. Its message may quote an address or a text. */
export function nameOf(e: unknown): string {
  const { _tag, reason, name, code } = (typeof e === "object" && e !== null ? e : {}) as Record<string, unknown>;
  return [_tag ?? name ?? typeof e, reason, code].filter((x) => typeof x === "string" && /^[\w-]{1,60}$/.test(x)).join(" ") || "unknown error";
}
