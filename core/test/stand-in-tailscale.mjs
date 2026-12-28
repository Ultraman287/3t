/**
 * Stands in for tailscaled and tailscale: the few answers of tailscaled's local API that core/src/tailnet.ts uses. A test says what
 * the tailnet does by writing `says.json` next to it; what was dialled is noted in `dialled`. Every tailnet address is this machine.
 */
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";

const [name, ...args] = process.argv.slice(2);
const socket = args.find((a) => a.startsWith("--socket=")).slice("--socket=".length);
const dir = dirname(socket);
const says = () => { try { return JSON.parse(readFileSync(`${dir}/says.json`, "utf8")); } catch { return { BackendState: "NeedsLogin" }; } };
appendFileSync(`${dir}/ran`, `${JSON.stringify([name, ...args])}\n`);
if (name === "tailscale") {
  // `up` waits for the sign-in.
  setInterval(() => says().BackendState === "Running" && process.exit(0), 50);
  setTimeout(() => says().upFails && process.exit(1), 100);
} else {
  writeFileSync(`${dir}/pid`, String(process.pid));
  const server = createServer((req, res) => {
    if (req.url.startsWith("/localapi/v0/status")) return res.end(JSON.stringify(says()));
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, client) => {
    const host = req.headers["dial-host"];
    const port = Number(req.headers["dial-port"]);
    appendFileSync(`${dir}/dialled`, `${host} ${port}\n`);
    const to = says().ports?.[port] ?? port;
    const up = connect(to, "127.0.0.1", () => {
      client.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: ts-dial\r\nConnection: upgrade\r\n\r\n");
      client.pipe(up).pipe(client);
    });
    up.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")).on("close", () => client.destroy());
    client.on("error", () => up.destroy()).on("close", () => up.destroy());
  });
  // The real one, too, takes the place of one that was killed.
  rmSync(socket, { force: true });
  server.listen(socket);
  process.on("SIGTERM", () => process.exit(0));
}
