/** The files of a tab that is looked at live. The stream itself is T3's, see test/live. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Frame } from "../src/backend.ts";
import { type Eye, Watching } from "../src/watch.ts";
import { until, wait } from "./ui.ts";

const jpeg = (n: number): Uint8Array => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 2, n, 0, 0, 0, 0, 0]);

test("a fast page gives its newest pictures, few files, and none after the end", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  const told: Frame[] = [];
  const watching = new Watching(join(dir, "frames"), (f) => told.push(f), () => {}, { between: 10, patience: 60 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let eye!: Eye;
  let stopped = 0;
  const look = (e: Eye) => ((eye = e), () => void stopped++);
  watching.start("m", "tab", look);
  assert.equal(told[0]!.state, "loading");
  for (let n = 0; n < 60; n++) (eye.picture(jpeg(n)), await wait(2));
  await wait(40);
  const ready = told.filter((f) => f.state === "ready");
  assert.ok(ready.length > 4 && ready.length < 40, `${ready.length} pictures`);
  assert.ok(existsSync(ready.at(-1)!.path!));
  await until("old files to go", () => readdirSync(join(dir, "frames")).length <= 4);

  eye.connected(false);
  await until("a word about it", () => told.at(-1)!.state === "failed");
  eye.picture(jpeg(1));
  await until("pictures again", () => told.at(-1)!.state === "ready");

  watching.stop("m", "another");
  assert.equal(stopped, 0);
  watching.start("m", "gone", undefined);
  assert.equal(stopped, 1);
  const count = told.length;
  eye.picture(jpeg(2));
  await wait(30);
  assert.deepEqual([told.length, told.at(-1)!.state], [count, "failed"]);
  watching.close();
  assert.equal(existsSync(join(dir, "frames")), false);
});
