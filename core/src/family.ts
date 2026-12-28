/** What the interface knows of the agents of one open thread, and the lines that bring it up to date. */
import type { Agents, Lineage } from "./backend.ts";
import { parts, showableRow } from "./fit.ts";
import { check, type FromCore, LIMITS, type Node } from "./protocol.ts";

export interface SentAgents {
  /** State, words and what was left out. A change of these needs the whole tree. */
  head: string;
  nodes: Map<string, { json: string; under: string | undefined }>;
}

type Place = { env: string; thread: string };

/** The node, or a plain one in its place: one mistake must not hide the agents under it. */
function showableNode(node: Node, log: (line: string) => void): Node {
  const checked = check("core", { t: "node", env: "e", thread: "t", item: node }, "strict");
  if (checked.ok) return node;
  log(`node: ${"error" in checked ? checked.error : "unknown"}`);
  const { id, under, order, state } = node;
  return { id, ...(under === undefined ? {} : { under }), order, kind: "other", title: "This agent cannot be shown in full", state, opens: false, talks: false, why: "other" };
}

/**
 * The lines from what was sent to what is true. A parent is written before what is under it and removed after it, so that the
 * tree is whole after every line. With more than `resend` changes the whole tree is cheaper.
 */
export function agentLines(at: Place, now: Agents, was: SentAgents | null, resend: number, log: (line: string) => void): { list: FromCore[]; lines: FromCore[]; sent: SentAgents } {
  const { items, ...head } = now;
  const nodes = items.map((n) => showableNode(n, log));
  const sent: SentAgents = { head: JSON.stringify(head), nodes: new Map(nodes.map((n) => [n.id, { json: JSON.stringify(n), under: n.under }])) };
  const changed = nodes.filter((n) => was?.nodes.get(n.id)?.json !== sent.nodes.get(n.id)!.json);
  const gone = [...(was?.nodes.keys() ?? [])].filter((id) => !sent.nodes.has(id));
  if (was === null || was.head !== sent.head || changed.length + gone.length > resend || sent.nodes.size + gone.length > LIMITS.nodes) {
    const all = parts(nodes);
    return { sent, lines: [], list: all.map((part, i) => ({ t: "tree", ...at, ...head, first: i === 0, last: i === all.length - 1, items: part })) };
  }
  // Each stands after the one above it, so backwards the lowest go first.
  return { sent, list: [], lines: [...changed.map((item): FromCore => ({ t: "node", ...at, item })), ...gone.reverse().map((id): FromCore => ({ t: "node_gone", ...at, id }))] };
}

/** The message, with a row that carries its count of changes, and the row as sent for the next comparison. */
export function lineageLine(at: Place, now: Lineage, was: { row: string; rev: number }, log: (line: string) => void): { line: FromCore; sent: { row: string; rev: number } } {
  const { row, ...rest } = now;
  const shown = row && showableRow(row, log);
  const json = shown ? JSON.stringify(shown) : "";
  const rev = json === "" || json === was.row ? was.rev : was.rev + 1;
  const line: FromCore = { t: "lineage", ...at, ...rest, ...(shown ? { row: { ...shown, rev } } : {}) };
  const checked = check("core", line, "strict");
  if (checked.ok) return { line, sent: { row: json === "" ? was.row : json, rev } };
  log(`lineage: ${"error" in checked ? checked.error : "unknown"}`);
  // Without it the view would come without a lineage, which the protocol promises.
  return { line: { t: "lineage", ...at, talks: false, why: "other", live: now.live }, sent: was };
}
