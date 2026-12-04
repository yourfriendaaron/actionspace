/**
 * The feed's quiet actions: the admin pages' own reads the people view leaves
 * out, the package's list by default and the kernel's own list when given.
 */

import { describe, expect, it } from "vitest";
import type { FeedStore, FeedStoreQuery } from "../src/db/audit/feed.js";
import { ADMIN_CHANGE_ACTIONS, FEED_QUIET_ACTIONS, readFeed } from "../src/domain/audit-feed.js";

function recordingStore(): { store: FeedStore; queries: FeedStoreQuery[] } {
  const queries: FeedStoreQuery[] = [];
  return {
    queries,
    store: {
      list: async (query) => {
        queries.push(query);
        return [];
      },
      filterChoices: async () => ({ people: [], services: [], apps: [] }),
      backgroundCounts: async () => [],
    },
  };
}

describe("the feed's quiet actions", () => {
  it("leaves out the package's admin reads by default", async () => {
    const { store, queries } = recordingStore();
    await readFeed(store, { view: "people" });
    expect(queries[0]!.quiet_actions).toEqual(FEED_QUIET_ACTIONS);
    expect(queries[0]!.change_actions).toEqual(ADMIN_CHANGE_ACTIONS);
  });

  it("leaves out the kernel's own list when one is given", async () => {
    const { store, queries } = recordingStore();
    const quiet = [...FEED_QUIET_ACTIONS, "kernel.list_example_access"];
    await readFeed(store, { view: "people" }, { quiet_actions: quiet });
    expect(queries[0]!.quiet_actions).toEqual(quiet);
  });

  it("leaves out every admin page's own reads, the displays and cloud agents pages' included", () => {
    expect(FEED_QUIET_ACTIONS).toContain("kernel.list_displays");
    expect(FEED_QUIET_ACTIONS).toContain("kernel.list_cloud_agents");
    // The kill switch page reads its freezes, agent clients and signing keys on every view.
    for (const read of ["kernel.list_frozen_capabilities", "kernel.list_service_principals", "kernel.list_signing_keys"]) {
      expect(FEED_QUIET_ACTIONS).toContain(read);
    }
    // The model credentials page lists the credentials' versions on every view.
    expect(FEED_QUIET_ACTIONS).toContain("kernel.list_model_credentials");
  });

  it("counts a model credential rotation as a change", () => {
    expect(ADMIN_CHANGE_ACTIONS).toContain("kernel.rotate_model_credential");
  });

  it("counts every Authorization page write as a change, a role set there included", () => {
    for (const action of ["kernel.invite_user", "kernel.cancel_invite", "kernel.dismiss_access_request", "kernel.set_app_role"]) {
      expect(ADMIN_CHANGE_ACTIONS).toContain(action);
    }
  });

  it("counts every display administrative action as a change", () => {
    for (const action of [
      "kernel.enroll_display",
      "kernel.rename_display",
      "kernel.suspend_display",
      "kernel.resume_display",
      "kernel.revoke_display",
      "kernel.grant_display_role",
      "kernel.revoke_display_role",
    ]) {
      expect(ADMIN_CHANGE_ACTIONS).toContain(action);
    }
  });

  it("counts pausing every cloud agent as a change, beside suspending the agent clients", () => {
    expect(ADMIN_CHANGE_ACTIONS).toContain("kernel.suspend_agent_clients");
    expect(ADMIN_CHANGE_ACTIONS).toContain("kernel.pause_all_cloud_agents");
  });

  it("names only the kernel's own actions", () => {
    for (const action of [...FEED_QUIET_ACTIONS, ...ADMIN_CHANGE_ACTIONS]) expect(action).toMatch(/^kernel\./);
  });
});
