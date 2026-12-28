// node check.mjs <T3 packages/contracts/src, with effect resolvable from it>   checks every fixture here against T3's own RPC schemas
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const src = resolve(process.argv[2] ?? ".");
const here = dirname(fileURLToPath(import.meta.url));
const load = (path) => import(pathToFileURL(path).href);
const effect = (name) => load(createRequire(join(src, "x.js")).resolve(`effect/${name}`));
const Schema = await effect("Schema");
const RpcSchema = await effect("rpc/RpcSchema");
const { WsRpcGroup } = await load(join(src, "rpc.ts"));
const { COMPOSER_CONTEXT_KINDS } = await load(join(src, "composerContext.ts"));
const { WorkflowQuestion } = await load(join(src, "workflow.ts"));
const RPC = WsRpcGroup.requests;
const strict = { onExcessProperty: "error" };
const test = (schema, value) => Schema.decodeUnknownSync(Schema.toCodecJson(schema), strict)(value);
const item = (method) => RpcSchema.getStreamSchemas(RPC.get(method).successSchema).value.success;
let checked = 0, bad = 0;
const check = (where, run) => { checked++; try { const v = run(); if (v?.kind === "unknown-event") throw new Error("decoded as an unknown event"); } catch (e) { bad++; console.log(`FAIL ${where}\n  ${String(e.message).split("\n").slice(0, 4).join("\n  ")}`); } };
for (const file of readdirSync(here).filter((f) => f.endsWith(".json")).sort()) {
  const fx = JSON.parse(readFileSync(join(here, file), "utf8"));
  const stream = (where, part) => {
    (part.shell ?? []).forEach((v, i) => check(`${file} ${where}.shell[${i}]`, () => test(item("orchestration.subscribeShell"), v)));
    (part.thread ?? []).forEach((v, i) => check(`${file} ${where}.thread[${i}]`, () => test(item("orchestration.subscribeThread"), v)));
  };
  stream("pending", fx);
  for (const [name, part] of Object.entries(fx.outcomes)) stream(name, part);
  for (const a of fx.answers) {
    check(`${file} ${a.name}`, () => test(RPC.get(a.method).payloadSchema, a.payload));
    // The schemas drop context records they cannot read, so count them.
    const records = a.payload.context?.records;
    if (records) check(`${file} ${a.name} records`, () => {
      const kept = test(RPC.get(a.method).payloadSchema, a.payload).context.records.filter((r) => COMPOSER_CONTEXT_KINDS.includes(r.kind));
      if (kept.length !== records.length) throw new Error("a context record was dropped");
    });
    // A wrong field must fail, or this check proves nothing.
    check(`${file} ${a.name} rejects junk`, () => {
      try { test(RPC.get(a.method).payloadSchema, { ...a.payload, notAField: 1 }); } catch { return; }
      throw new Error("an unknown field was accepted");
    });
    if (a.success !== undefined) check(`${file} ${a.name} success`, () => test(RPC.get(a.method).successSchema, a.success));
  }
  fx.refusals.forEach((r, i) => check(`${file} refusal[${i}]`, () => test(RPC.get(r.method).errorSchema, r.error)));
  if (fx.question) check(`${file} question`, () => test(WorkflowQuestion, fx.question));
}
console.log(`${checked} checked, ${bad} failed`);
process.exit(bad ? 1 : 0);
