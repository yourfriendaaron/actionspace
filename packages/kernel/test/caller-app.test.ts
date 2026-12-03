/**
 * Which app a service acts for (`AUTHZ-04`, `AUTHZ-10`): its binding, never
 * the input's say. A caller that is not a service on its own account is a
 * `404` for the capability's resource; an unbound service, a mismatched app
 * and an app outside those the call accepts are each one `403`
 * `business_rule` shape.
 */

import { describe, expect, it } from "vitest";
import { DomainError, Forbidden, NotFound } from "@yourfriendaaron/capability";
import type { InvocationContext } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import { callerApp } from "../src/domain/caller-app.js";
import { requireBindingToApp, requireServiceAppBinding } from "../src/domain/policy.js";

const TOKEN = { jti: "tok_01", iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 };
const BINDINGS = { boundAppOf: async (serviceId: string) => ({ svc_notes: "notes" })[serviceId] };

const context = (principal: { sub: string; type: "service" | "user" }, actingFor = principal): InvocationContext =>
  buildAuthzContext({ principal, acting_for: actingFor, roles: [], scopes: [], claims: "fresh", token: TOKEN }) as unknown as InvocationContext;

const service = (sub: string): InvocationContext => context({ sub, type: "service" });

async function refusal(promise: Promise<unknown>): Promise<DomainError> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof DomainError)) throw new Error("expected a refusal");
  return error;
}

describe("callerApp", () => {
  it("answers the bound app, alone or matching the input's, and among the apps the call accepts", async () => {
    expect(await callerApp(BINDINGS, service("svc_notes"), { resource: "kernel.thing" })).toBe("notes");
    expect(await callerApp(BINDINGS, service("svc_notes"), { resource: "kernel.thing", app: "notes", among: ["notes"] })).toBe("notes");
  });

  it("answers a person, or a service acting for one, as not found", async () => {
    const person = await refusal(callerApp(BINDINGS, context({ sub: "usr_01", type: "user" }), { resource: "kernel.thing" }));
    expect(person).toBeInstanceOf(NotFound);
    expect(person.status).toBe(404);
    const delegated = await refusal(
      callerApp(BINDINGS, context({ sub: "svc_notes", type: "service" }, { sub: "usr_01", type: "user" }), { resource: "kernel.thing" }),
    );
    expect(delegated.status).toBe(404);
  });

  it("refuses an unbound service, another app and an app the call does not accept with one shape", async () => {
    const refusals = await Promise.all([
      refusal(callerApp(BINDINGS, service("svc_unbound"), { resource: "kernel.thing" })),
      refusal(callerApp(BINDINGS, service("svc_notes"), { resource: "kernel.thing", app: "calendar" })),
      refusal(callerApp(BINDINGS, service("svc_notes"), { resource: "kernel.thing", among: ["calendar"] })),
    ]);
    for (const error of refusals) {
      expect(error).toBeInstanceOf(Forbidden);
      expect([error.status, (error as Forbidden).reason]).toEqual([403, "business_rule"]);
    }
    expect(refusals.map((error) => error.detail)).toEqual([
      "The calling service is not bound to an app; an association is established server-side.",
      "The calling service is bound to a different app.",
      "The calling service is bound to an app this call does not accept.",
    ]);
  });
});

describe("the deprecated binding reads", () => {
  const store = { bindingForService: async (serviceId: string) => (serviceId === "svc_notes" ? { serviceId, appName: "notes" } : undefined) };

  it("answer the binding itself, as they did before callerApp", async () => {
    expect(await requireServiceAppBinding(store, "svc_notes")).toEqual({ serviceId: "svc_notes", appName: "notes" });
    expect(await requireBindingToApp(store, "svc_notes", "notes")).toEqual({ serviceId: "svc_notes", appName: "notes" });
  });

  it("refuse an unbound service and another app as callerApp does", async () => {
    const refusals = await Promise.all([refusal(requireServiceAppBinding(store, "svc_unbound")), refusal(requireBindingToApp(store, "svc_notes", "calendar"))]);
    expect(refusals.map((error) => [error.status, (error as Forbidden).reason, error.detail])).toEqual([
      [403, "business_rule", "The calling service is not bound to an app; an association is established server-side."],
      [403, "business_rule", "The calling service is bound to a different app."],
    ]);
  });
});
