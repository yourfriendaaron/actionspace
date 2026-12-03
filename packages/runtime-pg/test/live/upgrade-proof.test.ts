/**
 * The upgrade proof on a real server (`DATA-04`): for every domain with an
 * upgrade template, the oldest committed migration an app can hold, then each
 * upgrade the domain renders, leaves the schema with the catalog shape a fresh
 * render gives, and an upgrade that changes nothing is no upgrade.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  renderAgentTasksMigration,
  renderAgentTasksViewersMigration,
  renderAgentTriggersTimerMigration,
  renderMetricSubscriptionsMigration,
  renderMetricSubscriptionsUuidv7Migration,
  renderNotificationsEnvelopeMigration,
  renderNotificationsMigration,
} from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { catalogShape } from "./catalog-shape.js";
import { createPooledDb } from "./support.js";

const suffix = randomBytes(4).toString("hex");

type Render = (schema: string) => string;

interface UpgradedDomain {
  /** The oldest migration an app holds: a fixture under `fixtures/` with `__SCHEMA__`, or a render. */
  oldest: Render;
  /** Each upgrade the domain renders, in the order an app commits them. */
  upgrades: readonly Render[];
  /** What a new app commits, in order: the current template, and the upgrades it does not carry. */
  fresh: readonly Render[];
}

const fixture =
  (name: string): Render =>
  (schema) =>
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").replaceAll("__SCHEMA__", schema);

const DOMAINS: Record<string, UpgradedDomain> = {
  notifications: {
    oldest: fixture("notifications-3.25.sql"),
    upgrades: [(schema) => renderNotificationsEnvelopeMigration({ schema })],
    fresh: [(schema) => renderNotificationsMigration({ schema })],
  },
  "agent-tasks": {
    // The current render without what the two upgrades add. The slice 1 fixture predates more than they
    // carry (the execution profile, the read set, the transcript store), which an app commits by hand.
    oldest: (schema) =>
      [
        renderAgentTasksMigration({ schema }),
        `DROP TABLE ${schema}.agent_timer`,
        `ALTER TABLE ${schema}.agent_triggers DROP CONSTRAINT ck_agent_triggers_kind`,
        `ALTER TABLE ${schema}.agent_triggers ADD CONSTRAINT ck_agent_triggers_kind CHECK (kind IN ('record_change', 'schedule', 'mention', 'contact_message'))`,
        `ALTER TABLE ${schema}.agent_tasks DROP COLUMN sponsor_sub, DROP COLUMN maintainer_sub`,
      ].join("\n--> statement-breakpoint\n"),
    upgrades: [(schema) => renderAgentTriggersTimerMigration({ schema }), (schema) => renderAgentTasksViewersMigration({ schema })],
    fresh: [(schema) => renderAgentTasksMigration({ schema })],
  },
  "metric-subscriptions": {
    oldest: (schema) => renderMetricSubscriptionsMigration({ schema }),
    upgrades: [(schema) => renderMetricSubscriptionsUuidv7Migration({ schema })],
    fresh: [(schema) => renderMetricSubscriptionsMigration({ schema }), (schema) => renderMetricSubscriptionsUuidv7Migration({ schema })],
  },
};

let db: IsolatedDatabase;
const schemas: string[] = [];

beforeAll(async () => {
  db = await createPooledDb(2);
});

afterAll(async () => {
  for (const schema of schemas) await db.raw(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await db?.close();
});

async function apply(schema: string, sql: string): Promise<void> {
  for (const statement of sql.split("--> statement-breakpoint")) await db.raw(statement);
  schemas.includes(schema) || schemas.push(schema);
}

describe("every upgrade template", () => {
  it.each(Object.entries(DOMAINS))("%s: the oldest migration then each upgrade matches a fresh render, and the upgrade changes something", async (name, domain) => {
    const label = name.replaceAll("-", "_");
    const old = `up_${label}_old_${suffix}`;
    const fresh = `up_${label}_new_${suffix}`;

    await apply(old, domain.oldest(old));
    const before = await catalogShape(db.raw, old);
    for (const upgrade of domain.upgrades) await apply(old, upgrade(old));
    for (const render of domain.fresh) await apply(fresh, render(fresh));

    const upgraded = await catalogShape(db.raw, old);
    expect(upgraded).not.toEqual(before);
    expect(upgraded).toEqual(await catalogShape(db.raw, fresh));
  });
});
