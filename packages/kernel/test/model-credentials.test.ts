/**
 * The model credential area's capabilities through a real registry and the
 * pipeline, over an in-memory `SqlClient` and the package's in-memory secret
 * store: a rotation writes the store and never puts the value in an answer,
 * an audit row or a log line (`SEC-05`); an app reading through the package's
 * reader takes the new value at its next call, at once after a provider's
 * `401`; only the administrator's scopes rotate; and an app's report is held
 * to its binding.
 */

import { Forbidden, NotFound, Registry, createInvoker, createMemorySecretStore, createModelCredentialReader, withModelCredential } from "@yourfriendaaron/capability";
import type { AuthzContext, AuthzFields, InvocationMeta } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { afterEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { MODEL_CREDENTIAL_LIST_LIMIT } from "../src/capabilities/model-credentials/model-credentials.js";
import type { SqlClient } from "../src/db-client.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES, KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-11-20T09:30:00.000Z");
const ADMIN = "usr_01K5ADMIN000000000000000000";
const SERVICE = "svc_notes";
/** Never a real key: the string every answer, audit row and log line is searched for. */
const SENTINEL = "mk-sentinel-7f3a9c2e5b1d4068";
const OLD_VALUE = "mk-previous-0a1b2c3d";
const NAME = "model-provider";
const META: InvocationMeta = { correlation_id: "cor_model_credential", request_id: "req_model_credential", surface: "ui" };

type Row = Record<string, unknown>;

/** The two tables and the service binding, answered from maps in the driver's shape. */
function fakeDatabase(bindings: Record<string, string>) {
  const rotations = new Map<string, Row>();
  const reads = new Map<string, Row>();
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      if (text.includes("FROM kernel.service_app_binding")) {
        const app = bindings[String(values[0])];
        return { rows: app === undefined ? [] : [{ app_name: app }] };
      }
      if (text.startsWith("SELECT name, rotated_at")) return { rows: [...rotations.values()] };
      if (text.startsWith("SELECT name, app_name")) return { rows: [...reads.values()] };
      if (text.startsWith("INSERT INTO kernel.model_credential_read")) {
        reads.set(`${String(values[0])}/${String(values[1])}`, { name: values[0], app_name: values[1], read_at: values[2], version: values[3] });
        return { rows: [] };
      }
      if (text.startsWith("INSERT INTO kernel.model_credential ")) {
        rotations.set(String(values[0]), { name: values[0], rotated_at: values[1], rotated_by: values[2], version: values[3] });
        return { rows: [] };
      }
      throw new Error(`unexpected statement: ${text}`);
    },
  } as unknown as SqlClient;
  return { client, rotations, reads };
}

function context(fields: Partial<AuthzFields> = {}): AuthzContext {
  return buildAuthzContext({
    principal: { sub: ADMIN, type: "user" },
    acting_for: { sub: ADMIN, type: "user" },
    roles: ["kernel.admin"],
    scopes: [...ADMIN_PAGE_SCOPES],
    claims: "fresh",
    token: { jti: "tok_model_credential", iss: "https://kernel.fixture.test", aud: "https://kernel.fixture.test", exp: 4102444800 },
    ...fields,
  }) as unknown as AuthzContext;
}

const SERVICE_CONTEXT = context({
  principal: { sub: SERVICE, type: "service" },
  acting_for: { sub: SERVICE, type: "service" },
  roles: [],
  scopes: [KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT],
});

function harness() {
  configureFixtureIdentity();
  const store = createMemorySecretStore([{ name: NAME, label: "Model provider key", consoleUrl: "https://console.provider.example/keys" }], {
    [NAME]: OLD_VALUE,
  });
  const db = fakeDatabase({ [SERVICE]: "notes" });
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }), secretStore: store, now: () => NOW },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: {
      begin: async ({ domain, read_only }) => ({ domain, read_only, handle: db.client, commit: async () => undefined, rollback: async () => undefined }),
    },
  });
  const call = (name: string, input: unknown, ctx: AuthzContext = context()) => {
    const cap = registry.get(name);
    if (cap === undefined) throw new Error(`${name} was not declared`);
    // An app reports over REST; the page calls on `ui`.
    return invoke(cap, input, ctx, name === "record_model_credential_read" ? { ...META, surface: "rest" } : META);
  };
  return { store, db, call, rows: runtime.memory.rows, logs: runtime.memory.logs };
}

afterEach(() => {
  resetKernelIdentity();
});

describe("rotate_model_credential", () => {
  it("writes the new value into the secret store and puts it in no answer, audit row or log line", async () => {
    const { store, db, call, rows, logs } = harness();
    const answer = await call("rotate_model_credential", { name: NAME, value: `  ${SENTINEL}\n` });
    expect(answer).toEqual({ name: NAME, rotated_at: NOW.toISOString() });
    expect(await store.read(NAME)).toEqual({ value: SENTINEL, version: "2" });
    expect(db.rotations.get(NAME)).toEqual({ name: NAME, rotated_at: NOW, rotated_by: ADMIN, version: "2" });
    const rotation = rows.filter((row) => JSON.stringify(row).includes("kernel.rotate_model_credential"));
    expect(rotation).toHaveLength(1);
    // A refusal stages a row and a line too: the value must be absent from those as well.
    await expect(call("rotate_model_credential", { name: "not-listed", value: SENTINEL })).rejects.toBeInstanceOf(NotFound);
    await expect(call("rotate_model_credential", { name: NAME, value: `${SENTINEL} two` })).rejects.toMatchObject({ code: "invalid_input" });
    const everything = JSON.stringify({ answer, rows, logs, rotations: [...db.rotations.values()] });
    expect(everything).not.toContain(SENTINEL);
  });

  it("is refused to anyone without the administrator's write scope, and to every service", async () => {
    const { store, call } = harness();
    const reader = context({ scopes: [KERNEL_SCOPES.MODEL_CREDENTIAL_READ] });
    await expect(call("rotate_model_credential", { name: NAME, value: SENTINEL }, reader)).rejects.toBeInstanceOf(Forbidden);
    const service = context({
      principal: { sub: SERVICE, type: "service" },
      acting_for: { sub: SERVICE, type: "service" },
      roles: [],
      scopes: [KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE],
    });
    await expect(call("rotate_model_credential", { name: NAME, value: SENTINEL }, service)).rejects.toBeInstanceOf(NotFound);
    const delegated = context({ acting_for: { sub: "usr_01K5OTHER000000000000000000", type: "user" } });
    await expect(call("rotate_model_credential", { name: NAME, value: SENTINEL }, delegated)).rejects.toThrow();
    expect(await store.read(NAME)).toEqual({ value: OLD_VALUE, version: "1" });
  });
});

describe("an app reading the credential the kernel rotated", () => {
  it("takes the new value at its next call once its cache lapses, and at once after the provider refuses the old one", async () => {
    const { store, call } = harness();
    let clock = 0;
    const reader = createModelCredentialReader({ name: NAME, store, ttlMs: 60_000, now: () => clock });
    const sent: string[] = [];
    const provider = async (key: string) => {
      sent.push(key);
      if (key !== (await store.read(NAME)).value) throw Object.assign(new Error("refused"), { status: 401 });
      return "ok";
    };
    const unauthorized = (err: unknown) => (err as { status?: number }).status === 401;
    expect(await withModelCredential(reader, provider, unauthorized)).toBe("ok");

    await call("rotate_model_credential", { name: NAME, value: SENTINEL });
    // Within the cache window the old key is sent, refused, and the call retried with the new one.
    expect(await withModelCredential(reader, provider, unauthorized)).toBe("ok");
    expect(sent).toEqual([OLD_VALUE, OLD_VALUE, SENTINEL]);

    // A second reader that never met a refusal takes it once its window lapses.
    const quiet = createModelCredentialReader({ name: NAME, store, ttlMs: 60_000, now: () => clock });
    await call("rotate_model_credential", { name: NAME, value: `${SENTINEL}-next` });
    expect(await quiet.get()).toBe(`${SENTINEL}-next`);
    await call("rotate_model_credential", { name: NAME, value: `${SENTINEL}-last` });
    expect(await quiet.get()).toBe(`${SENTINEL}-next`);
    clock = 60_000;
    expect(await quiet.get()).toBe(`${SENTINEL}-last`);
  });
});

describe("list_model_credentials and record_model_credential_read", () => {
  it("lists each credential's name, rotation and every app's last read, current or stale, and never a value", async () => {
    const { call } = harness();
    await call("record_model_credential_read", { name: NAME, version: "1" }, SERVICE_CONTEXT);
    expect(await call("list_model_credentials", {})).toEqual({
      credentials: [
        {
          name: NAME,
          label: "Model provider key",
          console_url: "https://console.provider.example/keys",
          rotated_at: null,
          reads: [{ app: "notes", read_at: NOW.toISOString(), status: "current" }],
        },
      ],
      store_configured: true,
    });
    await call("rotate_model_credential", { name: NAME, value: SENTINEL });
    const after = await call("list_model_credentials", {});
    expect(after).toMatchObject({ credentials: [{ rotated_at: NOW.toISOString(), reads: [{ app: "notes", status: "stale" }] }] });
    expect(JSON.stringify(after)).not.toContain(SENTINEL);
    await call("record_model_credential_read", { name: NAME, version: "2" }, SERVICE_CONTEXT);
    expect(await call("list_model_credentials", {})).toMatchObject({ credentials: [{ reads: [{ app: "notes", status: "current" }] }] });
  });

  it("holds a read to the service's binding: a person is not found, an unbound service is refused", async () => {
    const { call, db } = harness();
    await expect(call("record_model_credential_read", { name: NAME }, context({ scopes: [KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT] }))).rejects.toBeInstanceOf(NotFound);
    const unbound = context({
      principal: { sub: "svc_unbound", type: "service" },
      acting_for: { sub: "svc_unbound", type: "service" },
      roles: [],
      scopes: [KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT],
    });
    await expect(call("record_model_credential_read", { name: NAME }, unbound)).rejects.toBeInstanceOf(Forbidden);
    await expect(call("record_model_credential_read", { name: "not-listed" }, SERVICE_CONTEXT)).rejects.toBeInstanceOf(NotFound);
    expect(db.reads.size).toBe(0);
  });

  it("lists nothing and rotates nothing when the composition passes no secret store", async () => {
    configureFixtureIdentity();
    const registry = new Registry();
    declareKernelCapabilities({ freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) }, registry);
    const db = fakeDatabase({});
    const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
    const invoke = createInvoker({
      ...runtime.ports,
      handles: { begin: async ({ domain, read_only }) => ({ domain, read_only, handle: db.client, commit: async () => undefined, rollback: async () => undefined }) },
    });
    expect(await invoke(registry.get("list_model_credentials")!, {}, context(), META)).toEqual({ credentials: [], store_configured: false });
    await expect(invoke(registry.get("rotate_model_credential")!, { name: NAME, value: SENTINEL }, context(), META)).rejects.toBeInstanceOf(NotFound);
  });

  it("refuses a secret store listing more credentials than the area lists, at declaration and before any request", () => {
    configureFixtureIdentity();
    const entries = Array.from({ length: MODEL_CREDENTIAL_LIST_LIMIT + 1 }, (_, index) => ({ name: `key-${String(index)}`, label: `Key ${String(index)}` }));
    const declared = (count: number) =>
      declareKernelCapabilities(
        {
          freeze: { isFrozen: async () => false },
          clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }),
          secretStore: createMemorySecretStore(entries.slice(0, count)),
        },
        new Registry(),
      );
    // The bound itself is declared, and lists every entry: none is cut off.
    expect(declared(MODEL_CREDENTIAL_LIST_LIMIT)).toBeUndefined();
    expect(() => declared(MODEL_CREDENTIAL_LIST_LIMIT + 1)).toThrow(/65 credentials.*64/);
  });
});
