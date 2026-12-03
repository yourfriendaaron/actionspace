/**
 * desk's serving process: the server on its own origin's port, signing people
 * in through the kernel, until SIGTERM or SIGINT, when the listener and the
 * pool close.
 */
import { fileURLToPath } from "node:url";
import { createKernelVerifier } from "@yourfriendaaron/capability/jwt";
import { createLogger, runMain } from "@yourfriendaaron/runtime-pg";
import { databaseUrl, deskOrigin, deskTls, kernelOrigin, listenPort, sessionKey, webClient } from "./config.js";
import { createDeskRuntime } from "./composition-root.js";
import { createDeskApp, listenDesk } from "./surfaces/server.js";

const BUILD = "0000000000000000.000000000000.000000000000";
const logger = createLogger({ app: "desk", build: BUILD });

async function serve(): Promise<void> {
  const origin = deskOrigin();
  const kernel = kernelOrigin();
  const port = listenPort();
  const client = webClient();
  const runtime = createDeskRuntime({ databaseUrl, build: BUILD, logger });
  try {
    const app = createDeskApp({
      origin,
      kernel: { dialUrl: kernel, clientId: client.clientId, clientSecret: client.clientSecret(), resource: origin },
      verifier: createKernelVerifier({ issuer: kernel, audience: origin, jwksUri: `${kernel}/jwks.json`, logger }),
      sessionKey: sessionKey(),
      runtime,
      uiDir: fileURLToPath(new URL("../dist-ui/", import.meta.url)),
      build: BUILD,
      logger,
    });
    const listener = await listenDesk(app, { port, tls: deskTls(), logger });
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        void listener.close().then(resolve, resolve);
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    });
  } finally {
    await runtime.close();
  }
}

await runMain(serve, { logger });
