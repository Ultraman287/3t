/** Private files: mode 600, in folders only this user can enter, replaced whole or not at all. */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

export const privateDir = (path: string): string => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
};

export function readPrivate(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Without this a power cut may undo a rename, and with it all that was written to the new file. */
function syncDir(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A power cut leaves the old file or the new one, never half a login. */
export function writePrivate(path: string, text: string): void {
  privateDir(dirname(path));
  const next = `${path}.${randomUUID().slice(0, 8)}`;
  try {
    const fd = openSync(next, "wx", 0o600);
    try {
      // Unlike writeSync this writes all of it or throws, as on a full disk.
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(next, path);
    syncDir(dirname(path));
  } catch (e) {
    rmSync(next, { force: true });
    throw e;
  }
}
