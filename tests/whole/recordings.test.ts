/** Every recorded situation of fixtures/protocol, opened thread by thread in the real app. The pictures are for a person to read. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { card, NOWHERE, Person } from "./aim.ts";
import { Run } from "./app.ts";

const root = mkdtempSync(join(tmpdir(), "3t-recordings-"));
after(() => rmSync(root, { recursive: true, force: true }));

for (const name of ["items", "requests", "unknown", "streaming", "limits", "two-machines"]) {
  test(name, async () => {
    const session = join(import.meta.dirname, "../../fixtures/protocol", `${name}.jsonl`);
    const lines = readFileSync(session, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const opened = new Set(lines.filter((m) => m.t === "open").map((m) => `${m.env}/${m.thread}`));
    const dir = join(root, name);
    // The app decides where cards stand, and remembers it: a first short run tells.
    const first = new Run(dir, `recorded-${name}`, new Person().wait(4_000).picture("cards"), { replay: session });
    assert.equal(await first.done, 0, first.output);
    const saved = JSON.parse(readFileSync(join(dir, "state/live.json"), "utf8")) as Record<"order" | "entries", { env: string; id: string; group?: string }[]>;
    const listed = saved.order.map((k) => `${k.env}/${k.id}`);
    for (const id of opened) assert.ok(listed.includes(id), `${id} is not listed`);
    // Those in groups, and those put aside, have no card of their own; other tests open them.
    const places = saved.entries.map((k) => `${k.env}/${k.id}`);
    console.log(`# ${places.filter((p) => opened.has(p)).length} of ${opened.size} opened`);
    const person = new Person().wait(3_000);
    places.forEach((id, i) => {
      if (i > 0 && i % 6 === 0) person.look(NOWHERE).press("next").wait(700);
      if (opened.has(id)) person.choose(card(i % 6)).look(NOWHERE).wait(200).picture(`open-${id.replace(/^.*\/(thread-)?/, "")}`).press("back").wait(100);
    });
    const run = new Run(dir, `recorded-${name}`, person, { replay: session });
    assert.equal(await run.done, 0, run.output);
    assert.doesNotMatch(run.output, /core: /);
    console.log(`# ${name}: ${run.report()}`);
  });
}
