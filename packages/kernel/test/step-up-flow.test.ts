/**
 * The shared step-up flow every confirming surface calls
 * (`startStepUpFlow`, `finishStepUpFlow`), driven with a stub flow: the
 * refusals before the redirect, the cancelled and missing-token mappings,
 * a throwing check, and the one final action (`SEC-30a`, `SEC-17`).
 */

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConfirmationRefusal } from "../src/protocol/mandate-signing.js";
import { createKernelLogger } from "../src/log-events.js";
import { finishStepUpFlow, startStepUpFlow, stepUpRefusalCopy } from "../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps, StepUpFlowSurface, StepUpReturn } from "../src/surfaces/protocol-surface.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { fixtureSessionCookie, fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER } from "./identity-fixture.js";

const SECRET = Buffer.alloc(32, 7);
const ORIGIN = "https://kernel.test";
const PERSON = "usr_person";
const ID = "item_1";

const protocol = {
  stateSecret: SECRET,
  token: { users: { findBySubject: async () => undefined } },
  provider: {
    authorizeEndpoint: "https://idp.test/authorize",
    tokenEndpoint: "https://idp.test/token",
    clientId: "client",
    clientSecret: "secret",
    redirectUri: `${ORIGIN}/authorize/callback`,
    stepUp: { acrValues: ["phr"], acceptedAcr: ["phr"] },
  },
  onStepUp: async () => new Response("unused"),
} as unknown as ProtocolSurfaceDeps;

interface Stub {
  surface: StepUpFlowSurface;
  refusals: string[];
  failures: string[];
}

function stub(): Stub {
  const refusals: string[] = [];
  const failures: string[] = [];
  const surface: StepUpFlowSurface = {
    protocol,
    log: createKernelLogger({ write: () => undefined }),
    idField: "stub_id",
    refuse: (c, id, reason) => {
      refusals.push(`${id}:${reason}`);
      return c.text(`refused ${reason}`, 403);
    },
    fail: (c, stage) => {
      failures.push(stage);
      return c.text("failed", 503);
    },
  };
  return { surface, refusals, failures };
}

describe("startStepUpFlow", () => {
  function startApp(s: Stub, load: (subject: string) => Promise<ConfirmationRefusal | undefined>, fields = true): Hono {
    const app = new Hono();
    app.post("/start", (c) =>
      startStepUpFlow(c, s.surface, {
        id: ID,
        correlationId: "cor_1",
        origin: ORIGIN,
        pageName: "stub",
        readFields: async () => (fields ? { challenge_id: "chl_1" } : undefined),
        loadAndCheck: load,
      }),
    );
    return app;
  }
  const ok = async (): Promise<undefined> => undefined;
  let signedIn: Record<string, string> = {};
  beforeEach(() => {
    configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
    signedIn = { cookie: fixtureSessionCookie(SECRET, PERSON), "sec-fetch-site": "same-origin" };
  });
  afterEach(() => resetKernelSurfaces());

  it("refuses a cross-origin form before reading the session", async () => {
    const s = stub();
    let loaded = false;
    const app = startApp(s, async () => {
      loaded = true;
      return undefined;
    });
    const res = await app.request("/start", { method: "POST", headers: { ...signedIn, "sec-fetch-site": "cross-site" } });
    expect(res.status).toBe(403);
    expect(s.refusals).toEqual([`${ID}:not_found`]);
    expect(loaded).toBe(false);
  });

  it("refuses a request with no session", async () => {
    const s = stub();
    const res = await startApp(s, ok).request("/start", { method: "POST", headers: { "sec-fetch-site": "same-origin" } });
    expect(res.status).toBe(403);
    expect(s.refusals).toEqual([`${ID}:not_found`]);
  });

  it("refuses a form missing its fields", async () => {
    const s = stub();
    await startApp(s, ok, false).request("/start", { method: "POST", headers: signedIn });
    expect(s.refusals).toEqual([`${ID}:not_found`]);
  });

  it("answers the item's own refusal, such as a wrong status", async () => {
    const s = stub();
    await startApp(s, async () => "not_open").request("/start", { method: "POST", headers: signedIn });
    expect(s.refusals).toEqual([`${ID}:not_open`]);
  });

  it("answers a throwing load as a failure at stage view", async () => {
    const s = stub();
    const res = await startApp(s, async () => {
      throw new Error("db down");
    }).request("/start", { method: "POST", headers: signedIn });
    expect(res.status).toBe(503);
    expect(s.failures).toEqual(["view"]);
  });

  it("loads for the session subject and redirects to the provider with the flow", async () => {
    const s = stub();
    let loadedFor = "";
    const res = await startApp(s, async (subject) => {
      loadedFor = subject;
      return undefined;
    }).request("/start", { method: "POST", headers: signedIn });
    expect(loadedFor).toBe(PERSON);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("https://idp.test/authorize");
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    expect(s.refusals).toEqual([]);
  });

  it("answers step_up_unconfigured when the deployment has no step-up", async () => {
    const s = stub();
    s.surface.protocol = { ...protocol, provider: { ...protocol.provider!, stepUp: undefined } } as unknown as ProtocolSurfaceDeps;
    await startApp(s, ok).request("/start", { method: "POST", headers: signedIn });
    expect(s.refusals).toEqual([`${ID}:step_up_unconfigured`]);
  });
});

describe("finishStepUpFlow", () => {
  const startedAt = new Date("2026-01-01T00:00:00Z").toISOString();
  const flow = { stub_id: ID, subject: PERSON, startedAt, oidcNonce: "nonce_1", challenge_id: "chl_1" };

  beforeEach(() => configureKernelSurfaces(fixtureSurfacesConfig(ISSUER)));
  afterEach(() => resetKernelSurfaces());

  interface Run {
    stub: Stub;
    res: Response;
    finals: string[];
    checked: { idToken: string; nonce: string; subject: string }[];
  }

  async function finish(
    over: Partial<StepUpReturn> & { cookie?: string | null },
    check: () => Promise<ConfirmationRefusal | undefined> = async () => undefined,
    final: () => Promise<Response> | undefined = () => undefined,
  ): Promise<Run> {
    const s = stub();
    const finals: string[] = [];
    const checked: Run["checked"] = [];
    const returned: StepUpReturn = { idToken: "tok", flow, correlationId: "cor_1", ...over };
    const app = new Hono();
    app.get("/finish", (c) =>
      finishStepUpFlow(c, s.surface, returned, {
        finalStage: "final",
        stepUp: async (idToken, expected) => {
          checked.push({ idToken, nonce: expected.nonce, subject: expected.subject });
          return check();
        },
        finalAction: async ({ id, subject, text }) => {
          finals.push(`${id}:${subject}:${text("challenge_id")}`);
          return (await final()) ?? new Response("done", { status: 200 });
        },
      }),
    );
    const cookie = over.cookie === undefined ? fixtureSessionCookie(SECRET, PERSON) : over.cookie;
    const res = await app.request("/finish", { headers: cookie === null ? {} : { cookie } });
    return { stub: s, res, finals, checked };
  }

  it("refuses a return with no session", async () => {
    const run = await finish({ cookie: null });
    expect(run.stub.refusals).toEqual([`${ID}:not_found`]);
    expect(run.finals).toEqual([]);
    expect(run.checked).toEqual([]);
  });

  it("refuses a return whose session is another person's (subject mismatch)", async () => {
    const run = await finish({ cookie: fixtureSessionCookie(SECRET, "usr_other") });
    expect(run.stub.refusals).toEqual([`${ID}:not_found`]);
    expect(run.finals).toEqual([]);
  });

  it("refuses a flow missing its id or start time", async () => {
    const noId = await finish({ flow: { ...flow, stub_id: undefined } });
    expect(noId.stub.refusals).toEqual([":not_found"]);
    const noStart = await finish({ flow: { ...flow, startedAt: "nonsense" } });
    expect(noStart.stub.refusals).toEqual([`${ID}:not_found`]);
  });

  it("maps a cancelled sign-in to step_up_failed without checking a token", async () => {
    const run = await finish({ cancelled: true, idToken: undefined });
    expect(run.stub.refusals).toEqual([`${ID}:step_up_failed`]);
    expect(run.checked).toEqual([]);
  });

  it("maps a missing ID token to identity_provider_unavailable", async () => {
    const run = await finish({ idToken: undefined });
    expect(run.stub.refusals).toEqual([`${ID}:identity_provider_unavailable`]);
    expect(run.finals).toEqual([]);
  });

  it("answers the step-up check's refusal and runs no final action", async () => {
    const run = await finish({}, async () => "acr_not_accepted");
    expect(run.stub.refusals).toEqual([`${ID}:acr_not_accepted`]);
    expect(run.finals).toEqual([]);
  });

  it("answers a throwing step-up check as a failure at stage step_up", async () => {
    const run = await finish({}, async () => {
      throw new Error("jwks down");
    });
    expect(run.res.status).toBe(503);
    expect(run.stub.failures).toEqual(["step_up"]);
    expect(run.finals).toEqual([]);
  });

  it("answers a throwing final action as a failure at its stage", async () => {
    const run = await finish({}, async () => undefined, async () => {
      throw new Error("boom");
    });
    expect(run.stub.failures).toEqual(["final"]);
  });

  it("calls the final action once, with the flow's values, after a passing check", async () => {
    const run = await finish({});
    expect(run.res.status).toBe(200);
    expect(run.checked).toEqual([{ idToken: "tok", nonce: "nonce_1", subject: PERSON }]);
    expect(run.finals).toEqual([`${ID}:${PERSON}:chl_1`]);
    expect(run.stub.refusals).toEqual([]);
  });
});

describe("stepUpRefusalCopy", () => {
  it("words every step-up refusal in the surface's own verbs", () => {
    const copy = stepUpRefusalCopy({
      act: "Sign",
      acting: "Signing",
      thing: "signature",
      done: "signed",
      staleMessage: "stale",
      nonceAction: "again",
    });
    expect(copy.acr_not_accepted.message).toBe("Signing needs a stronger sign-in than the one you used.");
    expect(copy.step_up_unconfigured.action).toBe("Nothing was signed. Ask your administrator.");
    expect(copy.auth_time_stale.message).toBe("stale");
    expect(copy.nonce_mismatch.action).toBe("again");
  });
});
