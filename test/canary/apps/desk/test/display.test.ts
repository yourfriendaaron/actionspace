/**
 * The wall display's first visit starts an enrollment at the kernel and shows
 * the screen the user code alone; the device code stays in the sealed session.
 */
import { expect, it } from "vitest";
import type { SessionPort } from "@yourfriendaaron/capability";
import { deskDisplay } from "../src/surfaces/display.js";

it("starts an enrollment and shows the user code, never the device code", async () => {
  let sealed: string | undefined;
  const session: SessionPort = {
    get: () => sealed,
    set: (value) => {
      sealed = value;
    },
    clear: () => {
      sealed = undefined;
    },
  };
  const asked: string[] = [];
  const display = deskDisplay({
    kernel: "https://kernel.canary.test",
    clientSecret: () => "canary-secret",
    session,
    logger: { internal: () => undefined },
    fetch: async (input) => {
      asked.push(String(input));
      return Response.json({
        device_code: "canary-device-code",
        user_code: "WDJB-MJHT",
        verification_uri: "https://kernel.canary.test/device",
        expires_in: 600,
        interval: 5,
      });
    },
  });

  const state = await display.session();

  expect(asked).toEqual(["https://kernel.canary.test/device_authorization"]);
  expect(state).toMatchObject({ state: "pending", enrollment: { userCode: "WDJB-MJHT", verificationUri: "https://kernel.canary.test/device" } });
  expect(JSON.stringify(state)).not.toContain("canary-device-code");
  expect(sealed).toBeDefined();
});
