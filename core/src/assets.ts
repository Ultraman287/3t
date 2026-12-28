/**
 * Pictures and pages as files the interface can open. The core fetches them, because only it may talk to T3.
 * What a server sends is hostile until checked: size, type and every redirect are.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Asset } from "./backend.ts";
import { privateDir } from "./files.ts";
import { kindOf } from "./image.ts";
import { type Log, nameOf } from "./log.ts";

export const ASSET_LIMITS = {
  image: 32 * 1024 * 1024,
  /** T3 keeps pages of up to 25 MiB, with their pictures inside. */
  page: 26 * 1024 * 1024,
  /** Everything held at once. The oldest files go first. */
  total: 256 * 1024 * 1024,
  redirects: 3,
  timeoutMs: 30_000,
  /** An older file for the same picture stays this long, for an interface that is just opening it. */
  graceMs: 60_000,
} as const;

export type Reason = NonNullable<Asset["reason"]>;
export class AssetError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}

/** Said where the picture would be. For the other reasons the interface has its own words. */
const WHY: Partial<Record<Reason, string>> = {
  scope: "This login may not read files. Pair this machine again",
  gone: "The file is not there any more", offline: "The machine is away", too_large: "The file is too large", no_space: "The headset is full",
};

/** Where the bytes come from: an address already signed for this one file, or bytes at hand. */
export type Source = { url: string; page: boolean } | { bytes: Uint8Array };

interface Held {
  env: string;
  ref: string;
  path: string;
  bytes: number;
}

export class AssetFiles {
  #dir: string;
  #tell: (asset: Asset) => void;
  #log: Log;
  #limits: Record<keyof typeof ASSET_LIMITS, number>;
  #from: typeof globalThis.fetch;
  #held: Held[] = [];
  #busy = new Map<string, AbortController>();
  #timers = new Set<NodeJS.Timeout>();

  /** `root` is this program's alone: whatever an earlier core left there is deleted. */
  constructor(root: string, tell: (asset: Asset) => void, log: Log, limits: Partial<Record<keyof typeof ASSET_LIMITS, number>> = {}, fetchFrom: typeof globalThis.fetch = globalThis.fetch) {
    privateDir(root);
    for (const old of readdirSync(root)) rmSync(join(root, old), { recursive: true, force: true });
    this.#dir = privateDir(join(root, randomUUID()));
    this.#tell = tell;
    this.#log = log;
    this.#limits = { ...ASSET_LIMITS, ...limits };
    this.#from = fetchFrom;
  }

  /** Several requests for one file at a time are one fetch. */
  fetch(env: string, ref: string, source: () => Promise<Source>): void {
    const key = JSON.stringify([env, ref]);
    if (this.#busy.has(key)) return;
    const stop = new AbortController();
    this.#busy.set(key, stop);
    this.#tell({ env, ref, state: "loading" });
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(this.#limits.timeoutMs)]);
    void this.#load(source, signal)
      .then(async ({ held, asset }) => {
        if (stop.signal.aborted) return void (await rm(held.path, { force: true }));
        for (const old of this.#held.filter((h) => h.env === env && h.ref === ref)) this.#dropLater(old);
        this.#held.push({ env, ref, ...held });
        this.#makeRoom();
        this.#tell({ env, ref, ...asset });
      })
      .catch((e: unknown) => {
        if (stop.signal.aborted) return;
        const reason = reasonOf(e);
        // What the login lacks it will lack for every such file, and the interface is told each time.
        if (reason !== "scope") this.#log(`asset: ${reason}${reason === "other" ? ` (${nameOf(e)})` : ""}`);
        this.#tell({ env, ref, state: "failed", reason, ...(WHY[reason] === undefined ? {} : { text: WHY[reason] }) });
      })
      .finally(() => this.#busy.delete(key));
  }

  forget(env: string): void {
    for (const [key, stop] of this.#busy) if ((JSON.parse(key) as string[])[0] === env) stop.abort();
    for (const h of this.#held.filter((x) => x.env === env)) this.#drop(h);
  }

  close(): void {
    for (const stop of this.#busy.values()) stop.abort();
    for (const t of this.#timers) clearTimeout(t);
    rmSync(this.#dir, { recursive: true, force: true });
  }

  async #load(source: () => Promise<Source>, signal: AbortSignal): Promise<{ held: Omit<Held, "env" | "ref">; asset: Omit<Asset, "env" | "ref"> }> {
    const from = await within(source(), signal);
    const page = "url" in from && from.page;
    const data = "url" in from ? await this.#download(from.url, page ? this.#limits.page : this.#limits.image, signal) : Buffer.from(from.bytes);
    const kind = kindOf(data, page);
    if (kind === null) throw new AssetError("other");
    const path = join(this.#dir, `${randomUUID()}.${kind.extension}`);
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(data);
    } catch (e) {
      await rm(path, { force: true });
      throw e;
    } finally {
      await file.close();
    }
    const { mime, width, height } = kind;
    return { held: { path, bytes: data.length }, asset: { state: "ready", path, mime, bytes: data.length, ...(width && height ? { width, height } : {}) } };
  }

  async #download(first: string, max: number, signal: AbortSignal): Promise<Buffer> {
    const origin = new URL(first).origin;
    let url = first;
    for (let hop = 0; hop <= this.#limits.redirects; hop++) {
      const response = await this.#from(url, { redirect: "manual", signal, headers: { accept: "*/*" } });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const next = new URL(response.headers.get("location") ?? "", url);
        // The signed address must not reach another machine, and another machine must not choose what is shown.
        if (next.origin !== origin) throw new AssetError("other");
        url = next.href;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new AssetError(response.status === 404 || response.status === 410 ? "gone" : response.status === 401 || response.status === 403 ? "scope" : response.status >= 500 ? "offline" : "other");
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      // The length a server announces may be wrong, so the bytes themselves are counted.
      for await (const part of response.body ?? []) {
        size += part.length;
        if (size > max) throw new AssetError("too_large");
        parts.push(part);
      }
      return Buffer.concat(parts);
    }
    throw new AssetError("other");
  }

  #makeRoom(): void {
    let total = this.#held.reduce((n, h) => n + h.bytes, 0);
    while (total > this.#limits.total && this.#held.length > 1) {
      total -= this.#held[0]!.bytes;
      this.#drop(this.#held[0]!);
    }
  }

  #dropLater(h: Held): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#drop(h);
    }, this.#limits.graceMs);
    this.#timers.add(timer);
  }

  #drop(h: Held): void {
    const at = this.#held.indexOf(h);
    if (at >= 0) this.#held.splice(at, 1);
    void rm(h.path, { force: true });
  }
}

/** The source asks T3, which may never answer and cannot be told to stop. */
function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function reasonOf(e: unknown): Reason {
  if (e instanceof AssetError) return e.reason;
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") return "no_space";
  const name = (e as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || (e instanceof TypeError && e.message === "fetch failed") ? "offline" : "other";
}
