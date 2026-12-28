/** One core for each state folder: two would overwrite each other's logins and delete each other's files. */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer } from "node:net";

const TRIES = 30;

/**
 * Holds the folder until this process ends. Linux frees such a socket name with its process, however that ends, so
 * nothing stale can lock anybody out. False when another core holds it for longer than one needs to leave.
 */
export async function lockFolder(dir: string, tries = TRIES): Promise<boolean> {
  const name = `\x003t-core-${createHash("sha256").update(realpathSync(dir)).digest("hex").slice(0, 32)}`;
  for (let i = 0; i < tries; i++) {
    const got = await new Promise<boolean>((done) => {
      const server = createServer((stranger) => stranger.destroy());
      server.once("error", () => done(false));
      server.listen(name, () => (server.unref(), done(true)));
    });
    if (got) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
