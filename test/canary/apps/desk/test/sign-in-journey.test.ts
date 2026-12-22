/**
 * `IDN-09` 9b, from the contracts pack's templates/sign-in-journey.test.ts:
 * desk's browser session passes the sign-in journey's cases against the fake
 * kernel, on the app desk's server builds.
 */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { createInvoker } from "@yourfriendaaron/capability";
import { expectSignInJourney, fakeKernelOAuth, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { createDeskRegistry } from "../src/capabilities/desk/notes.js";
import { createDeskApp } from "../src/surfaces/server.js";

const APP = "desk";
const ORIGIN = "https://desk.canary.test";
const API = "/v1/notes";

it("passes the sign-in journey (IDN-09b)", async () => {
  const kernel = fakeKernelOAuth({ redirectUris: [`${ORIGIN}/auth/callback`] });
  await expectSignInJourney({
    app: APP,
    origin: ORIGIN,
    api: API,
    kernel: { fetch: kernel.fetch, approve: (url) => kernel.approve(url) },
    create: (deps) => {
      const { ports } = memoryRuntimePorts({ app: APP });
      if (ports.changeMarks === undefined) throw new Error("the memory ports carry change marks");
      const registry = createDeskRegistry(ports.changeMarks);
      return createDeskApp({
        ...deps,
        origin: ORIGIN,
        kernel: { dialUrl: kernel.dialUrl, clientId: kernel.clientId, clientSecret: kernel.clientSecret, resource: kernel.resource },
        verifier: kernel.verifier,
        sessionKey: randomBytes(32),
        runtime: { registry, invoke: createInvoker(ports, { registry }) },
        uiDir: fileURLToPath(new URL("../dist-ui/", import.meta.url)),
        build: "0000000000000000.000000000000.000000000000",
      });
    },
  });
}, 120_000);
