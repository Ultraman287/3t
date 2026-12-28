/**
 * Speech, end to end, on the headset: generated speech from a WAV file through a virtual microphone, the real microphone code, the
 * real Hex, the real app and core, a real T3 server, a scripted agent, and its answer back into the reader. The room is never
 * recorded: tools/voice/virtual_mic.sh makes the microphone. ONE and TWO are the files, LAST1 and LAST2 the last word of each.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import type { FromUi } from "../../core/src/protocol.ts";
import { BUTTON, card, NEW, NOWHERE, Person, TWO } from "./aim.ts";
import { Run } from "./app.ts";

const { ONE = "", TWO: SECOND = "", LAST1 = "", LAST2 = "", TX_MIC_TARGET } = process.env;
const server = new T3Server("voice");
const app = join(root, "voice-app");
let run: Run;
let first = "";

before(async () => {
  assert.equal(TX_MIC_TARGET, "t3f-test-mic", "never the real microphone");
  await server.start();
  await server.cli("project", "add", server.project);
  first = (await server.addThread("Talk to me", "pace 160 50 words 3 gap 0")).trim();
});
after(async () => {
  run?.kill();
  await stopAll();
});

/** 16 kHz mono s16. */
const lengthOf = (wav: string): number => Math.ceil((readFileSync(wav).length - 44) / 32);
const say = (wav: string): void => void spawn("bash", ["-c", 'play "$0"; wait', wav], { stdio: "ignore" });
const did = (r: Run) => r.asked().filter((m): m is Extract<FromUi, { t: "do" }> => m.t === "do");
const endOf = (r: Run, u: string): string | undefined => r.said().findLast((m) => m.t === "ack" && m.u === u)?.state;
const last = (text: string): string => text.toLowerCase().replace(/[.!?]$/, "").split(" ").at(-1)!;
const hearing = (name: string, p: Person): Run => new Run(app, name, p, { watched: true, act: "all", hears: true },
  { HOME: homedir(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR!, TX_MIC_TARGET: TX_MIC_TARGET! });

test("words spoken to an open thread are sent, and the answer streams in", async () => {
  const code = /token=([A-Z0-9]{12})/.exec(await server.link(server.port, "orchestration:operate"))![1]!;
  run = new Run(app, "v1-pair", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${server.port}`, code).wait(5_000), { watched: true, act: "all" });
  assert.equal(await run.done, 0, run.output);

  // Hex has its model by then.
  const p = new Person().wait(4_000).choose(card(0)).look("0,0").wait(5_000);
  p.speak("one", lengthOf(ONE) + 900).wait(200).picture("v2-writing").wait(2_800).picture("v2-words").press("select").wait(1_800).picture("v2-streaming").wait(9_000).picture("v2-answered");
  run = hearing("v2-talk", p);
  await run.reached("one");
  say(ONE);
  assert.equal(await run.done, 0, run.output);
  const [send] = did(run);
  assert.ok(send?.op === "send" && did(run).length === 1 && send.thread === first, JSON.stringify(did(run)));
  assert.equal(last(send.args.text), LAST1);
  assert.equal(endOf(run, send.u), "delivered");
  assert.equal(server.agent().filter((l) => l.prompt?.includes(send.args.text)).length, 1);
  const lines = run.lines();
  const at = lines.findIndex((l) => l.m.t === "do");
  const pieces = lines.slice(at).filter((l) => l.m.t === "append" && l.m.thread === first).length;
  assert.ok(pieces > 3, `the answer came in ${pieces} pieces`);
  console.log(`# heard: ${send.args.text}\n# the answer in ${pieces} pieces\n# ${run.report()}`);
});

test("a new thread is started by voice and opens by itself", async () => {
  const p = new Person().wait(4_000).choose(NEW).wait(700).choose(TWO[0]).look("0,0").wait(5_000);
  p.speak("two", lengthOf(SECOND) + 900).wait(3_000).picture("v3-words").press("select").wait(6_000).picture("v3-opened");
  run = hearing("v3-new", p);
  await run.reached("two");
  say(SECOND);
  assert.equal(await run.done, 0, run.output);
  const [launch] = did(run);
  assert.ok(launch?.op === "launch" && did(run).length === 1, JSON.stringify(did(run)));
  assert.equal(last(launch.args.text), LAST2);
  assert.equal(endOf(run, launch.u), "delivered");
  const made = run.said().findLast((m) => m.t === "ack" && m.u === launch.u && m.thread)?.thread;
  assert.ok(made && run.asked().some((m) => m.t === "open" && m.thread === made), "the new thread did not open");
  console.log(`# heard: ${launch.args.text}\n# ${run.report()}`);
});
