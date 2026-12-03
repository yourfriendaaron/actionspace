/* eslint-disable actionspace/no-raw-env -- the test process disables certificate verification for its own self-signed listeners */
/** Starts the fixture stack in the foreground, for Playwright's `webServer`. */
process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
import { startFixture } from "./stack.js";

const fixture = await startFixture();
let stopping = false;

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await fixture.close();
  process.exit(0);
}

process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

process.stdout.write(`fixture ready: kernel ${fixture.kernel}, app ${fixture.app}, identity ${fixture.idp}\n`);
