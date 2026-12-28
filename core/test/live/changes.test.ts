/** What an agent changed, from a real T3 server and a project under git: one turn, and the whole thread. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Core, stopAll, T3Server } from "./rig.ts";

const server = new T3Server("server");
const core = new Core("core");

before(async () => {
  for (const [name, text] of [["a.txt", "one\ntwo\nthree\nfour\n"], ["gone.txt", "x\n"]] as const) writeFileSync(join(server.project, name), text);
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t", "commit", "-qm", "one"]]) execFileSync("git", args, { cwd: server.project });
  await server.start();
  await server.cli("project", "add", server.project);
});
after(stopAll);

test("the end of a turn opens as files with their lines", async () => {
  const ui = await core.start();
  const { env } = await core.pair(server);
  assert.ok(env);
  await server.addThread("Edits", "frame-edit words 3 gap 0");
  const { id } = await ui.until("the row", () => [...(ui.rows.get(env)?.items.values() ?? [])].find((r) => r.title === "Edits"), 20_000);
  ui.send({ t: "open", env, thread: id });
  const item = await ui.until("the changes", () => ui.thread(env, id).items.find((i) => i.kind === "tool" && i.tool === "changes" && i.files), 30_000);
  const files = [
    { path: "a.txt", what: "changed", added: 1, removed: 1, lines: "@1 1\n one\n two\n-three\n+THREE\n four" },
    { path: "gone.txt", what: "deleted", added: 0, removed: 1, lines: "@1 0\n-x" },
    { path: "new.ts", what: "added", added: 1, removed: 0, lines: "@0 1\n+export const answer = 42; // new" },
  ];
  for (const about of [{ item: item.id }, {}]) {
    ui.send({ t: "diff", env, thread: id, ...about });
    const got = await ui.until("the files", () => ui.last("diff_is", (m) => m.item === about.item), 20_000);
    assert.deepEqual(got.files, files, got.text);
  }
});
