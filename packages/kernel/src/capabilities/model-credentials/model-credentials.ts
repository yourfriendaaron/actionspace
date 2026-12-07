// SECURITY: takes a live model provider credential from a kernel administrator and writes it into the host's secret store; a value echoed, logged or audited is a stolen key, `contracts/security.md` `SEC-05`.
/**
 * The model credential area (`contracts/scope.md`, optional): a kernel
 * administrator rotates a named model provider credential from the admin
 * pages, and each app reports when it read it.
 *
 * - `list_model_credentials` reads every credential the composition's
 *   `SecretStoreWriter` lists: its words, its vendor console link, when it was
 *   last rotated, and each app's last read with whether that read took the
 *   current value. Never a value: the kernel holds none.
 * - `rotate_model_credential` writes a pasted value into the host's secret
 *   store and records that it did. It is `restricted`, so its input is never
 *   logged or audited; the audit row's resource is the credential's name. It
 *   is `destructive` (the store keeps no copy of the value it replaced), asks
 *   on the page first, takes a human-only scope and is closed to every agent.
 * - `record_model_credential_read` is an app's service principal reporting a
 *   read from the store; the app comes from its binding, never the caller.
 *
 * Every one runs on the invocation's unit, so its row and the audit row commit
 * together (`AUD-10`). With no writer composed the list is empty and every
 * rotation is `404`.
 */

import { z } from "zod";
import { KERNEL_MODEL_CREDENTIAL_READ_PATH, NotFound, isDelegated, resourceTypes } from "@yourfriendaaron/capability";
import type { InvocationContext, Registry, SecretStoreWriter } from "@yourfriendaaron/capability";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import { MODEL_CREDENTIAL_RESOURCE, NO_SECRET_STORE, listedCredential, readStatus, rotateModelCredential } from "../../domain/model-credentials.js";
import { createModelCredentialStore } from "../../db/model-credentials/model-credentials.js";
import { kernelIdentity } from "../../identity/policy.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { unitOf } from "../unit.js";

const credentialResources = resourceTypes("kernel", "model_credential");

/**
 * The most credentials the area lists (`SecretStoreWriter.credentials`): the
 * one bound of both the listing's output and a composition's store, so every
 * credential REST can rotate is one the page shows.
 */
export const MODEL_CREDENTIAL_LIST_LIMIT = 64;

/** A secret's name in the store, as `kernel.model_credential` checks it. */
const NAME = z.string().max(64).regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "a credential name is lower case, digits, `.`, `_` and `-`, at most 64 characters");

/**
 * A pasted key. Surrounding whitespace is a paste's, never the key's; inside,
 * a key holds no whitespace or control character. 8 KiB is far above any
 * vendor's key.
 */
const VALUE = z
  .string()
  .max(8192)
  .transform((value) => value.trim())
  .refine((value) => value.length >= 8, "the value is at least 8 characters")
  .refine((value) => !/[\s\p{Cc}]/u.test(value), "the value holds no whitespace or control character");

/** A store's version of a value, as an app reports it. */
const VERSION = z.string().min(1).max(128);

const readItem = z.strictObject({
  app: z.string(),
  read_at: z.string(),
  /** `stale` while the app last read a value from before the latest rotation. */
  status: z.enum(["current", "stale"]),
});

const credentialItem = z.strictObject({
  name: z.string(),
  label: z.string(),
  /** Where a key is created and the old one retired; `null` when the composition names none. */
  console_url: z.string().nullable(),
  /** `null` before the kernel's first rotation of it. */
  rotated_at: z.string().nullable(),
  reads: z.array(readItem),
});

/**
 * A person acting for themselves is the only caller of a rotation: the scope is
 * human-only at the mint, and a service or a delegated token that carried it
 * anyway is refused as absent, before the store is reached.
 */
function refuseUnlessPerson(ctx: InvocationContext): void {
  if (isDelegated(ctx) || ctx.principal.type !== "user") {
    throw new NotFound("kernel.model_credential_rotator", "this caller is not a person acting for themselves");
  }
}

export interface ModelCredentialCapabilityOptions {
  /** The host's secret store, narrowed to the credentials it lists; absent, none is listed. */
  secretStore?: SecretStoreWriter;
  /** The instant a rotation or read is stamped with; the system clock when absent. */
  now?: () => Date;
}

export function declareModelCredentialCapabilities(options: ModelCredentialCapabilityOptions, registry: Registry): void {
  const writer = options.secretStore ?? NO_SECRET_STORE;
  const now = options.now ?? (() => new Date());
  // Refused here, before any request: a slice would leave the excess rotatable over REST but never listed.
  if (writer.credentials.length > MODEL_CREDENTIAL_LIST_LIMIT) {
    throw new Error(
      `declareModelCredentialCapabilities: the secret store lists ${String(writer.credentials.length)} credentials, more than the ${String(MODEL_CREDENTIAL_LIST_LIMIT)} the model credential area lists.`,
    );
  }

  registry.define({
    name: "list_model_credentials",
    title: "List the model provider credentials",
    summary:
      "Each model provider credential the kernel may rotate: its name, when it was last rotated, and when each app last read it and whether that read took the current value. Never a value.",
    required_scope: KERNEL_SCOPES.MODEL_CREDENTIAL_READ,
    agent_reachable: false,
    audit_action: "kernel.list_model_credentials",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: credentialResources.model_credential,
    // The model credentials page's read and its REST twin.
    surfaces: ["ui", "rest"],
    rest: { method: "GET", path: "/v1/model-credentials" },
    input: z.strictObject({}),
    output: z.strictObject({
      credentials: z.array(credentialItem).max(MODEL_CREDENTIAL_LIST_LIMIT),
      /** False when the composition passes no secret store: nothing can be rotated here. */
      store_configured: z.boolean(),
    }),
    handler: async (_input, ctx) => {
      const store = createModelCredentialStore(unitOf(ctx, "list_model_credentials"));
      const rotations = new Map((await store.listRotations()).map((row) => [row.name, row]));
      const reads = await store.listReads();
      return {
        credentials: writer.credentials.map((entry) => {
          const rotation = rotations.get(entry.name);
          return {
            name: entry.name,
            label: entry.label,
            console_url: entry.consoleUrl ?? null,
            rotated_at: rotation?.rotatedAt.toISOString() ?? null,
            reads: reads
              .filter((read) => read.name === entry.name)
              .map((read) => ({ app: read.appName, read_at: read.readAt.toISOString(), status: readStatus(rotation, read) })),
          };
        }),
        store_configured: writer !== NO_SECRET_STORE,
      };
    },
  });

  registry.define({
    name: "rotate_model_credential",
    title: "Rotate a model provider credential",
    summary:
      "Write a new value for one model provider credential into the host's secret store. Each app that reads it takes the new value within its cache window, and at once after the provider refuses the old one. The value is never kept, returned, logged or audited.",
    required_scope: KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE,
    // Setting the key apps call their model provider with: a person's act, never an agent's (`IDN-15d`).
    agent_reachable: false,
    audit_action: "kernel.rotate_model_credential",
    // `destructive`: the store keeps no copy of the value it replaced.
    side_effects: ["write", "destructive"],
    // The model credentials page asks first.
    confirmed_by: "app",
    // The input is a live credential: never logged or audited (`SEC-05`).
    data_class: "restricted",
    resource_type: credentialResources.model_credential,
    resource_id_path: "name",
    concurrency: {
      none: true,
      reason: "the pasted value is the whole change; of two concurrent rotations the store keeps one, and the audit log names both",
    },
    reversal: {
      none: true,
      reason: "the kernel never holds the value it replaced; the next rotation writes a new one",
    },
    surfaces: ["ui", "rest"],
    rest: { method: "POST", path: "/v1/model-credentials/{name}/rotate", success: 200 },
    failure_states: [
      { code: "not_found", status: 404, when: `The name is not a credential the composition's secret store lists (${MODEL_CREDENTIAL_RESOURCE}).` },
      { code: "service_unavailable", status: 503, when: "The secret store did not take the new value; nothing was recorded." },
    ],
    input: z.strictObject({ name: NAME, value: VALUE }),
    output: z.strictObject({ name: z.string(), rotated_at: z.string() }),
    handler: async (input, ctx) => {
      refuseUnlessPerson(ctx);
      const row = await rotateModelCredential(createModelCredentialStore(unitOf(ctx, "rotate_model_credential")), writer, {
        name: input.name,
        value: input.value,
        rotatedBy: ctx.principal.sub,
        now: now(),
      });
      return { name: row.name, rotated_at: row.rotatedAt.toISOString() };
    },
  });

  registry.define({
    name: "record_model_credential_read",
    title: "Record an app's read of a model provider credential",
    summary:
      "Record that the calling service's bound app read one model provider credential from the secret store, and which version, so the page shows whether each app that reads it took the latest rotation.",
    required_scope: KERNEL_SCOPES.MODEL_CREDENTIAL_REPORT,
    audit_action: "kernel.record_model_credential_read",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: credentialResources.model_credential,
    resource_id_path: "name",
    concurrency: {
      none: true,
      reason: "the app's one row takes its latest read; a concurrent report records a read just as recent",
    },
    // An app's service principal is the only caller.
    surfaces: ["rest", "job"],
    rest: { method: "POST", path: KERNEL_MODEL_CREDENTIAL_READ_PATH },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is not a service on its own account, or the name is not a credential the kernel lists." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
    ],
    input: z.strictObject({ name: NAME, version: VERSION.optional() }),
    output: z.strictObject({ app: z.string(), name: z.string(), read_at: z.string() }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "record_model_credential_read");
      const app = await callerApp(createServiceBindings(unit), ctx, {
        resource: MODEL_CREDENTIAL_RESOURCE,
        among: kernelIdentity().apps.map((candidate) => candidate.name),
      });
      listedCredential(writer, input.name);
      const readAt = now();
      await createModelCredentialStore(unit).recordRead({ name: input.name, appName: app, readAt, version: input.version });
      return { app, name: input.name, read_at: readAt.toISOString() };
    },
  });
}
