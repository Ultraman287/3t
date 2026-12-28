/**
 * T3's diff, one long git patch, as files the headset can show one at a time. Knows nothing of T3 but its marker for a
 * patch that was cut. The lines of a file go out as one text: see `lines` in docs/PROTOCOL.md, section 5.
 */
import { type DiffFile, LIMITS } from "./protocol.ts";
import { keepStart } from "./text.ts";

export interface Patch {
  /** Where the patch's repository lies in the project. Empty for the project itself. */
  under?: string;
  text: string;
}
export interface Files {
  files: DiffFile[];
  /** Files, or parts of them, are missing at the end. */
  more: number;
  /** T3 itself had cut the patch. */
  cut: boolean;
}

const MARKER = "[truncated]";
/** Longer lines are made by programs. */
const LINE = 400;

export function readPatches(patches: readonly Patch[]): Files {
  const all: DiffFile[] = [];
  let cut = false;
  for (const { under = "", text } of patches) {
    const end = text.trimEnd();
    const whole = !end.endsWith(MARKER);
    cut ||= !whole;
    const files = readPatch(whole ? text : end.slice(0, -MARKER.length).replace(/\n\n$/, ""));
    const path = (p: string): string => keepStart(under === "" ? p : `${under}/${p}`, LIMITS.short);
    for (const f of files) all.push({ ...f, path: path(f.path), ...(f.from === undefined ? {} : { from: path(f.from) }) });
    // The last one may have lost its end. Its counts are then those of what is there.
    if (!whole && files.length > 0) all.at(-1)!.cut ??= 0;
  }
  let room: number = LIMITS.diffTotal;
  const files = all.slice(0, LIMITS.diffFiles).map((f) => {
    room -= f.lines?.length ?? 0;
    if (room >= 0 || f.lines === undefined) return f;
    const { lines, ...rest } = f;
    return { ...rest, cut: (f.cut ?? 0) + lines.split("\n").length };
  });
  return { files, more: all.length - files.length, cut };
}

/** Lines within a hunk are counted, because a removed "-- x" looks like the header of a file. */
function readPatch(text: string): DiffFile[] {
  const out: DiffFile[] = [];
  let file: (DiffFile & { body: string[]; size: number }) | null = null;
  let old = 0;
  let now = 0;
  const close = (): void => {
    if (file === null) return;
    const { body, size: _size, ...f } = file;
    if (body.length > 0) f.lines = body.join("\n");
    out.push(f);
  };
  const add = (line: string): void => {
    const f = file!;
    const kept = shown(line);
    f.size += Buffer.byteLength(kept) + 1;
    if (f.size > LIMITS.diffText) f.cut = (f.cut ?? 0) + 1;
    else f.body.push(kept);
  };
  for (const line of text.split("\n")) {
    if (file !== null && (old > 0 || now > 0)) {
      const sign = line[0];
      if (sign === "+") now--, file.added++;
      else if (sign === "-") old--, file.removed++;
      else if (sign === " " || line === "" || line === "\r") old--, now--;
      if (sign === "\\") continue;
      add(line === "" ? " " : line);
      continue;
    }
    if (line.startsWith("diff --git ")) {
      close();
      file = { path: nameOf(line.slice(11)), what: "changed", added: 0, removed: 0, body: [], size: 0 };
      continue;
    }
    if (file === null) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk !== null) {
      old = Number(hunk[2] ?? 1);
      now = Number(hunk[4] ?? 1);
      add(`@${hunk[1]} ${hunk[3]}`);
    } else if (line.startsWith("new file mode")) file.what = "added";
    else if (line.startsWith("deleted file mode")) file.what = "deleted";
    else if (line.startsWith("rename from ")) file.what = "renamed", file.from = unquoted(line.slice(12));
    else if (line.startsWith("copy from ")) file.what = "added";
    else if (/^(rename|copy) to /.test(line)) file.path = unquoted(line.replace(/^\w+ to /, ""));
    else if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      const path = unquoted(line.slice(4).replace(/\t$/, ""));
      if (path !== "/dev/null") file.path = path.slice(2);
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true;
  }
  close();
  return out;
}

/** Only for files without `+++`: "a/x b/x", where both names are the same, or each in quotes. */
function nameOf(both: string): string {
  if (both.startsWith('"')) return unquoted(both.slice(0, both.indexOf('" ') + 1)).slice(2) || "unknown";
  return both.slice(2, (both.length - 1) / 2) || "unknown";
}

/** Git quotes names with unusual bytes as C does. */
function unquoted(name: string): string {
  if (!name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes: Buffer[] = [];
  const plain: Record<string, string> = { n: " ", t: " ", r: " ", a: "", b: "", f: "", v: "" };
  for (const [all, octal, letter] of name.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/gs)) {
    bytes.push(octal !== undefined ? Buffer.from([Number.parseInt(octal, 8)]) : Buffer.from(letter !== undefined ? (plain[letter] ?? letter) : all));
  }
  return Buffer.concat(bytes).toString("utf8").replaceAll("\0", "");
}

const shown = (line: string): string => {
  const plain = line.toWellFormed().replace(/[\0-\x08\x0b-\x1f\x7f]/g, "").replaceAll("\t", "    ");
  return plain.length > LINE ? `${plain.slice(0, LINE).toWellFormed()}\u2026` : plain;
};
