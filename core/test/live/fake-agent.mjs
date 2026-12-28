/**
 * An agent that speaks ACP and writes invented words. No network, no model. "words N gap MS" in a prompt sets length and
 * pace; "frame-ask" makes it request a permission; "frame-tool" makes it report a tool with a picture; "frame-form" makes it
 * ask questions of every shape; "frame-plan" makes it propose a plan; "frame-page" makes it publish a page through T3's own
 * html_render; "frame-edit" makes it change files where it stands; "frame-show" makes it show a picture by its path. "pace N MS" sets length and pace for later prompts that name none. It says what it was given and what it got as an answer in lines of the file $HOME/agent.jsonl.
 */
import { spawn } from "node:child_process";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const WORDS = "the index stalls when a page split meets a reader so it holds the latch briefly \u{1F680} and logs it".split(" ");
const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const note = (o) => appendFileSync(join(process.env.HOME, "agent.jsonl"), `${JSON.stringify(o)}\n`);
const FORM = {
  type: "object", required: ["layout", "checks", "name"],
  properties: {
    layout: { type: "string", title: "Layout", oneOf: [{ const: "tabs", title: "Tabs" }, { const: "list", title: "List" }] },
    checks: { type: "array", title: "Checks", minItems: 1, items: { type: "string", enum: ["types", "tests", "lint"] } },
    name: { type: "string", title: "Name" },
    loud: { type: "boolean", title: "Loud" },
  },
};
const cancelled = new Set();
const paces = new Map();
let sessions = 0;
let requests = 0;
const answers = new Map();
let servers = [];

const PAGE = `<!doctype html><style>body{font:16px sans-serif;padding:20px}button{font:inherit;padding:14px 20px}</style><h2>Latency by day</h2>
<button onclick="n.textContent=++c">Add one</button> <b id="n">0</b><script>let c=0</script><p><a href="https://example.com/a?b=c">Where the numbers come from</a></p>`;

/** Calls html_render as an agent does: over the MCP server that T3 names in session/new. */
async function publish(args) {
  const { command, args: argv, env } = servers.find((s) => s.command !== undefined);
  const mcp = spawn(command, argv, { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...Object.fromEntries((env ?? []).map((e) => [e.name, e.value])) } });
  const say = (m) => mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  say({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1.0.0" } } });
  try {
    for await (const line of createInterface({ input: mcp.stdout })) {
      const m = JSON.parse(line);
      if (m.id === 1) {
        say({ method: "notifications/initialized" });
        say({ id: 2, method: "tools/call", params: { name: "html_render", arguments: args } });
      } else if (m.id === 2) return m.result ?? { isError: true, content: [{ type: "text", text: JSON.stringify(m.error) }] };
    }
  } finally { mcp.kill(); }
}

async function prompt(id, sessionId, text) {
  cancelled.delete(sessionId);
  note({ prompt: text });
  const update = (u) => send({ method: "session/update", params: { sessionId, update: u } });
  if (/frame-tool/.test(text)) {
    const toolCallId = `tool-${++requests}`;
    update({ sessionUpdate: "tool_call", toolCallId, title: "Look at the page", kind: "other", status: "in_progress", rawInput: { page: 1 } });
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "image", data: DOT, mimeType: "image/png" } }], rawOutput: { content: [{ type: "image", data: DOT, mimeType: "image/png" }] } });
  }
  if (/frame-page/.test(text)) {
    const toolCallId = `tool-${++requests}`;
    const rawInput = { title: "Latency by day", height: 220, html: PAGE };
    update({ sessionUpdate: "tool_call", toolCallId, title: "mcp__t3-code__html_render", kind: "other", status: "in_progress", rawInput });
    const rawOutput = await publish(rawInput);
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput });
    if (rawOutput?.isError) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `html_render: ${rawOutput.content[0].text}\n\n` } });
  }
  if (/frame-show/.test(text)) {
    writeFileSync("shown.png", Buffer.from(DOT, "base64"));
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `![A dot](${join(process.cwd(), "shown.png")})\n\n` } });
  }
  if (/frame-edit/.test(text)) {
    writeFileSync("a.txt", "one\ntwo\nTHREE\nfour\n");
    writeFileSync("new.ts", "export const answer = 42; // new\n");
    rmSync("gone.txt", { force: true });
  }
  if (/frame-ask/.test(text)) {
    const own = `request-${++requests}`;
    send({
      id: own, method: "session/request_permission",
      params: {
        sessionId, toolCall: { toolCallId: `call-${requests}`, title: "npm test", kind: "execute", status: "pending", rawInput: { command: "npm test" } },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }],
      },
    });
    note({ answer: await new Promise((done) => answers.set(own, done)) });
  }
  if (/frame-form/.test(text)) {
    const own = `request-${++requests}`;
    send({ id: own, method: "elicitation/create", params: { sessionId, mode: "form", message: "How shall it look?", requestedSchema: FORM } });
    note({ answer: await new Promise((done) => answers.set(own, done)) });
  }
  if (/frame-plan/.test(text)) update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: `plan-${++requests}`, content: "# A plan\n\n1. Read\n2. Write" } });
  if (/pace (\d+) (\d+)/.exec(text) !== null) paces.set(sessionId, /pace (\d+) (\d+)/.exec(text));
  const [, words = 20, gap = 20] = /words (\d+) gap (\d+)/.exec(text) ?? paces.get(sessionId) ?? [];
  for (let i = 0; i < Number(words); i++) {
    if (cancelled.has(sessionId)) return send({ id, result: { stopReason: "cancelled" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${WORDS[i % WORDS.length]}${i % 15 === 14 ? "\n\n" : " "}` } });
    if (Number(gap) > 0) await new Promise((r) => setTimeout(r, Number(gap)));
  }
  send({ id, result: { stopReason: "end_turn" } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) answers.get(id)?.(result);
  else if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake", version: "1.0.0" }, authMethods: [] } });
  else if (method === "session/new") {
    servers = params.mcpServers ?? [];
    send({ id, result: { sessionId: `s-${process.pid}-${++sessions}` } });
  }
  else if (method === "session/cancel") {
    cancelled.add(params.sessionId);
    for (const done of answers.values()) done();
  } else if (method === "session/prompt") void prompt(id, params.sessionId, params.prompt.map((p) => p.text ?? "").join(" "));
  else if (id !== undefined) send({ id, error: { code: -32601, message: "not supported" } });
}
