// A stub start command for the `devUp` tests: `stub-command.mjs <log> <name> <mode> [<port>] [<more>...]`.
// `https` and `https-drip` take the paths of their key and certificate after
// the port, then the address to bind (`127.0.0.1` when absent); `env` takes
// `-` for the port, then the names of the variables to report.
// It appends `start|stop|ignored <name> <pid>` lines to <log>, so a test reads
// what ran, in which order, and which processes to look for afterwards.
// A start record means the mode's SIGTERM handler is already in place.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";

const [log, name, mode, port, ...more] = process.argv.slice(2);
const record = (event) => appendFileSync(log, `${event} ${name} ${process.pid}\n`);

const stay = () => setInterval(() => undefined, 1_000);
const stopOnSigterm = () =>
  process.on("SIGTERM", () => {
    record("stop");
    process.exit(0);
  });

if (["http", "https", "https-drip", "tcp", "idle", "env", "parent", "sleep"].includes(mode)) stopOnSigterm();
if (mode === "stubborn") process.on("SIGTERM", () => record("ignored"));

record("start");
console.log(`hello from ${name}`);
console.error(`warning from ${name}`);

const answer = (request, response) => {
  response.statusCode = new URL(request.url, "http://stub").pathname === "/health" ? 200 : 404;
  response.end();
};

switch (mode) {
  case "http":
    createHttpServer(answer).listen(Number(port), "127.0.0.1");
    break;
  case "https":
    createHttpsServer({ key: readFileSync(more[0]), cert: readFileSync(more[1]) }, answer).listen(Number(port), more[2] ?? "127.0.0.1");
    break;
  case "https-drip":
    // Completes TLS, then answers a byte at a time and never finishes a line.
    createTlsServer({ key: readFileSync(more[0]), cert: readFileSync(more[1]) }, (socket) => {
      const drip = setInterval(() => socket.write("H"), 400);
      socket.on("error", () => undefined);
      socket.on("close", () => clearInterval(drip));
    }).listen(Number(port), more[2] ?? "127.0.0.1");
    break;
  case "tcp":
    createTcpServer((socket) => socket.end()).listen(Number(port), "127.0.0.1");
    break;
  case "idle":
  case "sleep":
    // `sleep` is a one-shot step that never finishes its work.
    stay();
    break;
  case "env":
    // Each named variable this process holds, by value when its name ends `_SECRET` and by presence otherwise.
    for (const variable of more) {
      const value = process.env[variable];
      console.log(`${variable}=${value === undefined ? "<absent>" : variable.endsWith("_SECRET") ? value : "<present>"}`);
    }
    console.log("reported");
    stay();
    break;
  case "exit":
    process.exit(3);
    break;
  case "done":
    // A one-shot step: its work is the record, and it exits 0.
    break;
  case "exit-later":
    setTimeout(() => process.exit(4), 400);
    break;
  case "stubborn":
    stay();
    break;
  case "parent":
    // Leaves a process that ignores SIGTERM behind in its group.
    spawn(process.execPath, [fileURLToPath(import.meta.url), log, `${name}-child`, "stubborn"], { stdio: "ignore" });
    stay();
    break;
  default:
    process.exit(64);
}
