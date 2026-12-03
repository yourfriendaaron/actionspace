/**
 * A neutral composition for the identity and protocol tests: one kernel app,
 * one product app with an agent transport, one connector, and the product
 * app's scope group of the test's own.
 */

import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { configureKernelIdentity } from "../src/identity/policy.js";
import type { KernelIdentityConfig } from "../src/identity/policy.js";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";

export const ISSUER = "https://kernel.fixture.test";
export const KERNEL_AUDIENCE = "https://kernel.fixture.test";
export const APP_AUDIENCE = "https://app.fixture.test";
export const AGENT_AUDIENCE = `${APP_AUDIENCE}/mcp`;

export const MANIFEST = {
  apps: [
    { name: "kernel", base_url: KERNEL_AUDIENCE },
    { name: "notes", base_url: APP_AUDIENCE },
  ],
  resources: [KERNEL_AUDIENCE, APP_AUDIENCE, AGENT_AUDIENCE],
} as unknown as EnvironmentManifest;

export const NOTES_SCOPES = ["notes:read", "notes:write", "notes:owner"] as const;

export const NOTES_APP: KernelAppDefinition = {
  name: "notes",
  label: "Notes",
  scopes: NOTES_SCOPES,
  humanOnlyScopes: ["notes:owner"],
  ordinaryCeiling: ["notes:read", "notes:write"],
  roles: [{ name: "notes.user", label: "notes access" }],
};

export function fixtureIdentity(overrides: Partial<KernelIdentityConfig> = {}): KernelIdentityConfig {
  return {
    issuer: () => ISSUER,
    manifest: () => MANIFEST,
    connectors: () => [{ name: "notes-connector", resource: "notes", audience: AGENT_AUDIENCE }],
    apps: [NOTES_APP],
    ...overrides,
  };
}

export function configureFixtureIdentity(overrides: Partial<KernelIdentityConfig> = {}): void {
  configureKernelIdentity(fixtureIdentity(overrides));
}
