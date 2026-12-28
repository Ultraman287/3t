/** The owner of a test server, at the desk: does what the read-only headset must not. Speaks T3's RPC over its WebSocket. */
import type { T3Server } from "../../core/test/live/rig.ts";

export class Owner {
  #socket: WebSocket;
  #waiting = new Map<string, { done(): void; failed(e: Error): void }>();
  #n = 0;

  static async of(server: T3Server): Promise<Owner> {
    const token = (await server.cli("auth", "session", "issue", "--token-only", "--label", "owner")).trim().split("\n").at(-1)!;
    // Node's WebSocket takes headers; the types of browsers do not know that.
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?orchestrationProtocol=2`, { headers: { authorization: `Bearer ${token}` } } as never);
    await new Promise<void>((done, failed) => {
      socket.addEventListener("open", () => done(), { once: true });
      socket.addEventListener("error", () => failed(new Error("the owner cannot connect")), { once: true });
    });
    return new Owner(socket);
  }

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (e) => {
      const frame = JSON.parse(String(e.data));
      for (const m of Array.isArray(frame) ? frame : [frame]) {
        if (m._tag !== "Exit") continue;
        const call = this.#waiting.get(String(m.requestId));
        this.#waiting.delete(String(m.requestId));
        if (m.exit._tag === "Success") call?.done();
        else call?.failed(new Error(`T3 refused: ${JSON.stringify(m.exit).slice(0, 600)}`));
      }
    });
  }

  #command(command: { type: string; [key: string]: unknown }): Promise<void> {
    const id = String(++this.#n);
    const payload = { commandId: crypto.randomUUID(), createdBy: "user", creationSource: "web", ...command };
    this.#socket.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload, headers: [] }));
    return new Promise((done, failed) => this.#waiting.set(id, { done, failed }));
  }

  send(threadId: string, text: string): Promise<void> {
    return this.#command({ type: "message.dispatch", threadId, messageId: crypto.randomUUID(), text, attachments: [], deliveryIntent: "auto", dispatchMode: { type: "start_immediately" } });
  }
  group(threadId: string, id: string, name: string): Promise<void> {
    return this.#command({ type: "thread.group.set", threadId, group: { id, name } });
  }
  askFirst(threadId: string): Promise<void> {
    return this.#command({ type: "thread.runtime-mode.set", threadId, runtimeMode: "approval-required" });
  }
  close(): void {
    this.#socket.close();
  }
}
