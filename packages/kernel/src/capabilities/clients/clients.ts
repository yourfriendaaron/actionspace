/**
 * `register_web_client` (`WF-10`). `JWT-16` matches redirects exactly, so this
 * input schema decides what `/authorize` will ever accept. Not idempotent:
 * every call ends the previous secret. The audit subject is the app name so
 * denials carry one too (`CAP-26`). This is the only path that sets
 * `is_agent_client`. The UPDATE runs on the invocation's unit, so a refused
 * audit row rolls the rotation back and the old secret stays live (`AUD-10`).
 *
 * SECURITY: the output is a live secret, so the capability is `restricted` and
 * off the agent and UI surfaces (`CAP-15`); it is never logged or audited.
 */

import { z } from "zod";
import { resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { createClientStore, registerWebClient, retireAgentClient } from "../../domain/clients.js";
import { createServicePrincipalStore } from "../../domain/principals.js";
import type { ClientSecretMac } from "../../protocol/client-secret-mac.js";
import { MAX_REDIRECT_URIS, MAX_REDIRECT_URI_LENGTH, isRegistrableRedirect } from "../../protocol/redirect-uri.js";
import { unitOf } from "../unit.js";

const clientResources = resourceTypes("kernel", "client");

const appName = z.string().min(2).max(64);

const redirectUri = z
  .string()
  .min(1)
  .max(MAX_REDIRECT_URI_LENGTH)
  .refine(
    isRegistrableRedirect,
    "a redirect URI is an absolute https URI — or an http one on localhost, 127.0.0.1 or [::1] — " +
      "with no fragment, wildcard or credentials",
  );

export function declareClientCapabilities(
  mac: ClientSecretMac,
  registry: Registry,
): void {
  registry.define({
    name: "register_web_client",
    title: "Register an app's OAuth web client",
    summary:
      "Register one app's exact redirect URIs and issue its client secret, returned once; the approved agent connector's name registers it as an agent client.",
    required_scope: KERNEL_SCOPES.CLIENT_WRITE,
    audit_action: "kernel.register_web_client",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: clientResources.client,
    resource_id_path: "app",
    concurrency: {
      none: true,
      reason: "a registration REPLACES the credential set, so a lost update ends the losing registration's secret — which is what a second registration does anyway",
    },
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/apps/{app}/client-registration" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "No app carries that name. An ordinary registration never creates one; a connector registration refuses a name already held by a row that is not the approved agent client.",
      },
    ],
    input: z.strictObject({
      app: appName,
      redirect_uris: z.array(redirectUri).min(1).max(MAX_REDIRECT_URIS),
    }),
    output: z.object({
      client_id: z.string(),
      app: z.string(),
      redirect_uris: z.array(z.string()),
      client_secret: z.string(),
      is_agent_client: z.boolean(),
    }),
    handler: async (input, ctx) => {
      const store = createClientStore(unitOf(ctx, "register_web_client"));
      const { client, clientSecret } = await registerWebClient(store, {
        appName: input.app,
        redirectUris: input.redirect_uris,
      }, mac);
      return {
        client_id: client.id,
        app: client.name,
        redirect_uris: client.redirectUris,
        client_secret: clientSecret,
        is_agent_client: client.isAgentClient,
      };
    },
  });
  registry.define({
    name: "retire_agent_client",
    title: "Retire the approved agent connector's client",
    summary:
      "Rename the approved agent connector's client row and empty its redirect list, after its service principal is revoked, so a fresh client can be registered under the connector's name.",
    required_scope: KERNEL_SCOPES.CLIENT_WRITE,
    audit_action: "kernel.retire_agent_client",
    side_effects: ["write", "destructive"],
    confirmed_by: "none",
    // Restricted, as `register_web_client` is: the two share `kernel:client.write` (`JWT-15a`).
    data_class: "restricted",
    resource_type: clientResources.client,
    resource_id_path: "app",
    concurrency: {
      none: true,
      reason: "the rename is conditional on the connector's name, so a concurrent retire finds no row and fails closed",
    },
    reversal: {
      none: true,
      reason: "a retired client is never revived; a replacement is a new client from register_web_client",
    },
    surfaces: ["cli"],
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The name is not the approved connector's, or no agent client row holds it.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The client's service principal is not revoked.",
      },
    ],
    input: z.strictObject({ app: appName }),
    output: z.strictObject({
      client_id: z.string(),
      retired_name: z.string(),
    }),
    handler: async (input, ctx) => {
      const handle = unitOf(ctx, "retire_agent_client");
      const retired = await retireAgentClient(
        { clients: createClientStore(handle), principals: createServicePrincipalStore(handle) },
        { appName: input.app },
      );
      return { client_id: retired.clientId, retired_name: retired.retiredName };
    },
  });
}
