#!/usr/bin/env node
// node scripts/pinned-browser.mjs <command> [<arg>...]: runs <command> (a
// `playwright test`) against a browser served from the pinned Playwright
// image, so a screenshot is the image's rendering on every host: a browser on
// the host rasterises the same fonts with the host's hinting and spacing,
// which moves every line of text by a pixel or two. The design system's visual
// tier (`pnpm test:visual`) and the kernel fixture's journeys run through it.
//
// The image runs `playwright run-server` from this checkout's own
// playwright-core, copied into the container, so the server is the version the test
// runner speaks and nothing is installed or fetched in the container. The
// runner reaches it by PW_TEST_CONNECT_WS_ENDPOINT, and
// PW_TEST_CONNECT_EXPOSE_NETWORK=<loopback> carries the browser's requests to
// localhost back through the runner, so a server under test keeps listening on
// the host's loopback only. WF_VISUAL_IMAGE names the image to the run, which
// a configuration that compares screenshots requires before it loads, and
// WF_VISUAL_PORT gives the run's own server a free loopback port. The
// container is removed when the command ends, interrupted or not, and the
// command's exit status is kept.
//
// The container engine may be another host's, as in a CI job's runner
// container on the machine's socket: only the published loopback port must
// reach the runner, which `--network host` gives it.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The image the baselines render in, pinned by digest (`SEC-19`); Renovate moves it. */
const IMAGE = "mcr.microsoft.com/playwright:v1.64.1-noble@sha256:47b510dd9230bf0b9bfc9b20102241e577ea7a99334ab4c3ca19f19770e9b8ea";

const command = process.argv.slice(2);
if (command.length === 0) {
  process.stderr.write("usage: node scripts/pinned-browser.mjs <command> [<arg>...]\n");
  process.exit(2);
}

// playwright-core as @playwright/test resolves it, from the design system that pins it.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fromDesignSystem = createRequire(join(root, "packages/design-system/package.json"));
const core = dirname(createRequire(fromDesignSystem.resolve("@playwright/test")).resolve("playwright-core/package.json"));

/** A free loopback port, so two runs on one host share neither a browser nor a server. */
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = /** @type {import("node:net").AddressInfo} */ (server.address());
    server.close(() => resolve(free));
  });
  server.on("error", reject);
});
const port = await freePort();
const name = `pinned-browser-${String(port)}`;

const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
const stop = () => docker("rm", "-f", name);

// Copied in, not mounted: a CI job's checkout lives in its runner's container,
// a path the engine's host does not have, while `docker cp` sends the files over the socket.
const quiet = { stdio: /** @type {const} */ (["ignore", "ignore", "inherit"]) };
execFileSync(
  "docker",
  ["create", "--rm", "--init", "--name", name, "--user", "pwuser", "--workdir", "/home/pwuser",
    "-p", `127.0.0.1:${String(port)}:${String(port)}`,
    IMAGE, "node", "/playwright-core/cli.js", "run-server", "--port", String(port), "--host", "0.0.0.0"],
  quiet,
);
try {
  execFileSync("docker", ["cp", core, `${name}:/playwright-core`], quiet);
  execFileSync("docker", ["start", name], quiet);
} catch (error) {
  stop();
  throw error;
}

// Ready when the server answers a plain GET with 200: a bare connection is not
// enough, since a rootless engine's port forwarder accepts before the server listens.
let ready = false;
for (let attempt = 0; attempt < 120 && !ready; attempt += 1) {
  ready = await fetch(`http://127.0.0.1:${String(port)}/`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  if (ready) break;
  if (docker("ps", "-q", "--filter", `name=^${name}$`).stdout.trim() === "") break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}
if (!ready) {
  process.stderr.write(`pinned-browser: the browser server in ${IMAGE} did not start\n`);
  process.stderr.write(docker("logs", name).stderr ?? "");
  stop();
  process.exit(1);
}

// The command resolves as `pnpm exec` would resolve it: the package's own bins,
// then the workspace root's, then the caller's PATH.
const bins = [join(process.cwd(), "node_modules/.bin"), join(root, "node_modules/.bin"), process.env.PATH ?? ""];
const child = spawn(command[0], command.slice(1), {
  stdio: "inherit",
  env: {
    ...process.env,
    PATH: bins.join(delimiter),
    WF_VISUAL_IMAGE: IMAGE,
    WF_VISUAL_PORT: String(await freePort()),
    PW_TEST_CONNECT_WS_ENDPOINT: `ws://127.0.0.1:${String(port)}/`,
    PW_TEST_CONNECT_EXPOSE_NETWORK: "<loopback>",
  },
});
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    child.kill(signal);
    stop();
    process.exit(code);
  });
}
// A command that cannot start still removes the container.
child.on("error", (error) => {
  process.stderr.write(`pinned-browser: ${command[0]}: ${error.message}\n`);
  stop();
  process.exit(127);
});
child.on("exit", (code, signal) => {
  stop();
  process.exit(code ?? (signal === null ? 1 : 128));
});
