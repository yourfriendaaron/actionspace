/**
 * The sign-out capability's revoke reads the service's binding alone: an app
 * the composition defines but does not enroll in the spend policy is still
 * bound, and its family ends (`SEC-22`, `IDN-09`).
 */

import { afterEach, describe, expect, it } from "vitest";
import type { SqlClient } from "../src/db-client.js";
import { revokeBoundAppRefreshFamily } from "../src/domain/sessions.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-10-20T12:00:00.000Z");

/** The stores' reads answered for a bound app whose row and client are live. */
function unit(): SqlClient {
  return {
    query: async (text, values = []) => {
      if (text.includes("FROM kernel.service_app_binding")) {
        return { rows: [{ service_id: "svc_notes", app_name: "notes" }] };
      }
      if (text.includes("FROM kernel.refresh_token WHERE token_hash")) {
        return {
          rows: [
            {
              id: "rt_1",
              family_id: "fam_1",
              token_hash: String(values[0]),
              subject: "usr_1",
              client_id: "app_notes",
              granted_scopes: [],
              resource: "notes",
              issued_at: NOW,
              expires_at: NOW,
              last_redeemed_at: null,
              retired_at: null,
              revoked_at: null,
              revoked_reason: null,
            },
          ],
        };
      }
      if (text.includes("FROM kernel.app WHERE id")) {
        return {
          rows: [
            {
              id: "app_notes",
              name: "notes",
              audience: "https://notes.fixture.test",
              redirect_uris: [],
              is_agent_client: false,
              client_secret_hash: null,
              client_secret_mac: null,
            },
          ],
        };
      }
      if (text.includes("INSERT INTO kernel.refresh_family_revocation")) {
        return { rows: [{ family_id: "fam_1" }] };
      }
      return { rows: [] };
    },
  };
}

describe("revokeBoundAppRefreshFamily", () => {
  it("revokes the family of a defined app that is not spend-policy enrolled", async () => {
    // The fixture's `notes` app has no `spendPolicy: true`.
    configureFixtureIdentity();
    await expect(
      revokeBoundAppRefreshFamily(unit(), { serviceId: "svc_notes", refreshToken: "a-refresh-token", now: NOW }),
    ).resolves.toEqual({ familyId: "fam_1", outcome: "revoked", revokedAt: NOW });
  });
});

afterEach(() => resetKernelIdentity());
