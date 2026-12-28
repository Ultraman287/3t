/**
 * An agent that starts agents. It speaks ACP 2, needs no network and no model, and does what a plan in its prompt says:
 *
 *   PLAN<base64 of JSON>END      { delegate: [{ title, plan, ... }], native: [{ title, ms }], ask, words, gap }
 *
 * `delegate` calls T3's own tool `delegate_task` through the MCP server T3 gives it, so T3 makes real children, and a child whose
 * plan delegates makes grandchildren. More keys, like `runtimeMode`, go to the tool as they are. `native` are agents of its own, as providers report them: T3 shows only one
 * level of those for an ACP agent. Without a plan it says a few words.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = new Map();
/** How often each session was stopped. */
const stops = new Map();
const answers = new Map();
let count = 0;

/** T3's tools, over the program it names for them. */
function connect(server) {
  const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries((server.env ?? []).map((e) => [e.name, e.value])) }, stdio: ["pipe", "pipe", "ignore"] });
  const open = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.method === undefined) open.get(m.id)?.(m);
  });
  const ask = (method, params) => new Promise((done) => {
    const id = open.size + 1;
    open.set(id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const ready = ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1.0.0" } })
    .then(() => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`));
  return { call: (name, args) => ready.then(() => ask("tools/call", { name, arguments: args })), close: () => child.kill() };
}

export const encode = (plan) => `PLAN${Buffer.from(JSON.stringify(plan)).toString("base64")}END`;

async function prompt(sessionId, text) {
  const plan = JSON.parse(Buffer.from(/PLAN([\w+/=]+)END/.exec(text)?.[1] ?? "e30=", "base64").toString("utf8"));
  const update = (u, to = sessionId) => send({ method: "session/update", params: { sessionId: to, update: u } });
  const messageId = `m-${++count}`;
  update({ sessionUpdate: "user_message", messageId: `u-${count}`, content: [{ type: "text", text }] });
  update({ sessionUpdate: "state_update", state: "running" });
  const stopped = stops.get(sessionId);
  if (plan.delegate) {
    const server = servers.get(sessionId);
    const tools = connect(server);
    for (const { title, plan: own, ...how } of plan.delegate) {
      const got = await tools.call("delegate_task", { title, task: `Work. ${encode(own ?? {})}`, mode: "async", ...how });
      if (got.error || got.result?.isError) update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: `REFUSED ${JSON.stringify(got.error ?? got.result).slice(0, 600)}\n\n` } });
    }
    tools.close();
  }
  const natives = (plan.native ?? []).map(async ({ title, ms = 0 }, i) => {
    const id = `${sessionId}-n${i}`;
    update({ sessionUpdate: "subagent_update", sessionId: id, title, state: { state: "running" } });
    update({ sessionUpdate: "session_message", messageId: `d-${id}`, senderSessionId: sessionId, recipientSessionId: id, content: [{ type: "text", text: `Do ${title}` }] }, id);
    await wait(ms);
    update({ sessionUpdate: "agent_message_chunk", messageId: `a-${id}`, content: { type: "text", text: `${title} is done` } }, id);
    update({ sessionUpdate: "subagent_update", sessionId: id, state: { state: "idle", stopReason: "end_turn" } });
  });
  if (plan.ask) {
    const own = `request-${++count}`;
    send({
      id: own, method: "session/request_permission",
      params: {
        sessionId, toolCall: { toolCallId: `call-${count}`, title: "npm test", kind: "execute", status: "pending", rawInput: { command: "npm test" } }, title: "npm test",
        subject: { type: "tool_call", toolCall: { toolCallId: `call-${count}`, title: "npm test", kind: "execute", status: "pending", rawInput: { command: "npm test" } } },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }],
      },
    });
    await new Promise((done) => answers.set(own, done));
  }
  await Promise.all(natives);
  for (let i = 0; i < (plan.words ?? 3) && stops.get(sessionId) === stopped; i++) {
    update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: `word${i} ` } });
    await wait(plan.gap ?? 5);
  }
  update({ sessionUpdate: "state_update", state: "idle", stopReason: stops.get(sessionId) === stopped ? "end_turn" : "cancelled" });
}

if (process.argv[1]?.endsWith("family-agent.mjs")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === undefined) answers.get(id)?.();
    else if (method === "initialize") send({ id, result: { protocolVersion: 2, info: { name: "fake", version: "1.0.0" }, capabilities: { session: { mcp: { stdio: {} } } }, authMethods: [] } });
    else if (method === "session/new") {
      const sessionId = `s-${process.pid}-${++count}`;
      servers.set(sessionId, params.mcpServers?.find((s) => s.name === "t3-code"));
      send({ id, result: { sessionId } });
    } else if (method === "session/cancel" || method === "session/close") {
      // T3 closes the session of a turn that was steered before, in place of a cancel.
      stops.set(params.sessionId, (stops.get(params.sessionId) ?? 0) + 1);
      for (const done of answers.values()) done();
      if (id !== undefined) send({ id, result: {} });
    } else if (method === "session/prompt") {
      send({ id, result: {} });
      void prompt(params.sessionId, params.prompt.map((p) => p.text ?? "").join(" "));
    } else if (id !== undefined) send({ id, error: { code: -32601, message: "not supported" } });
  }
}
