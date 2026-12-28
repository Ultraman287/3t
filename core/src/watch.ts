/**
 * One browser tab, looked at live. T3 sends whole pictures; each becomes a file of its own that the interface can open.
 * Only the newest counts: what comes faster than it can be shown is dropped, and old files go at once.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Frame } from "./backend.ts";
import { privateDir } from "./files.ts";
import { kindOf } from "./image.ts";
import { type Log, nameOf } from "./log.ts";

const TIMES = {
  /** Between two pictures. A page that moves is followed well enough, and a headset has other work. */
  between: 120,
  /** Without a connection for this long it is said, while the trying goes on. */
  patience: 12_000,
};
/** Files kept, for an interface that is just opening one. */
const KEPT = 4;
const MAX_BYTES = 8 * 1024 * 1024;

/** What a source reports. `failed` can be followed by pictures again. */
export interface Eye {
  picture(jpeg: Uint8Array): void;
  connected(on: boolean): void;
  failed(text: string): void;
}
/** Starts looking and returns how to stop. */
export type Look = (eye: Eye) => () => void;

export class Watching {
  #dir: string;
  #tell: (frame: Frame) => void;
  #log: Log;
  #times: typeof TIMES;
  #now: { env: string; ref: string; stop: () => void } | null = null;
  #files: string[] = [];

  /** `dir` is this program's alone: whatever an earlier core left there is deleted. */
  constructor(dir: string, tell: (frame: Frame) => void, log: Log, times: Partial<typeof TIMES> = {}) {
    this.#dir = privateDir(dir);
    for (const old of readdirSync(dir)) rmSync(join(dir, old), { recursive: true, force: true });
    this.#tell = tell;
    this.#log = log;
    this.#times = { ...TIMES, ...times };
  }

  /** One tab at a time: another one replaces it. Without `look` there is nothing to see. */
  start(env: string, ref: string, look: Look | undefined): void {
    this.stop();
    if (look === undefined) return this.#tell({ env, ref, state: "failed", text: "This browser tab is not there any more" });
    let ended = false;
    let next: Uint8Array | null = null;
    let busy = false;
    let doubt: NodeJS.Timeout | undefined;
    const lost = (): void => {
      clearTimeout(doubt);
      doubt = setTimeout(() => this.#tell({ env, ref, state: "failed", text: "No connection to this browser. Still trying" }), this.#times.patience);
    };
    const show = async (): Promise<void> => {
      busy = true;
      while (next !== null && !ended) {
        const data = next;
        next = null;
        const path = await this.#keep(data).catch((e: unknown) => void this.#log(`watching: ${nameOf(e)}`));
        if (path && !ended) this.#tell({ env, ref, state: "ready", path });
        await new Promise((r) => setTimeout(r, this.#times.between));
      }
      busy = false;
    };
    this.#tell({ env, ref, state: "loading" });
    lost();
    const stop = look({
      picture: (jpeg) => {
        if (ended) return;
        clearTimeout(doubt);
        next = jpeg;
        if (!busy) void show();
      },
      connected: (on) => void (!on && !ended && lost()),
      failed: (text) => {
        clearTimeout(doubt);
        if (!ended) this.#tell({ env, ref, state: "failed", text });
      },
    });
    this.#now = {
      env, ref,
      stop: () => {
        ended = true;
        clearTimeout(doubt);
        stop();
      },
    };
  }

  /** Without a tab, whatever is looked at. */
  stop(env?: string, ref?: string): void {
    if (this.#now === null || (env !== undefined && this.#now.env !== env) || (ref !== undefined && this.#now.ref !== ref)) return;
    this.#now.stop();
    this.#now = null;
  }

  close(): void {
    this.stop();
    rmSync(this.#dir, { recursive: true, force: true });
  }

  async #keep(data: Uint8Array): Promise<string | undefined> {
    if (data.length > MAX_BYTES || kindOf(Buffer.from(data), false)?.mime !== "image/jpeg") return undefined;
    const path = join(this.#dir, `${randomUUID()}.jpg`);
    await writeFile(path, data, { flag: "wx", mode: 0o600 });
    this.#files.push(path);
    while (this.#files.length > KEPT) void rm(this.#files.shift()!, { force: true });
    return path;
  }
}
