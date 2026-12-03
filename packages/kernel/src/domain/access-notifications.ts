/**
 * What an access change tells people, each opt-in per adopter and off by
 * default, so a kernel that sets neither stages nothing:
 *
 * - **The welcome** (`kernel.access_granted`, `welcomeNotifications`): an
 *   invite, and a grant that gives a person their first role on an app,
 *   stage one notification to that person naming the app and the role, its
 *   one link the kernel's `/apps/<app>` page, which signs them in and opens
 *   the app. A pending invite's person is not yet a kernel subject, so the
 *   row is addressed to the invite itself (`NTF-01b`): the kernel's lookup
 *   resolves it to the invite's address while the invite is pending. A
 *   cancelled invite is undeliverable, and so is one redeemed before the
 *   drain sends: the person has signed in, which is what the welcome asks.
 * - **The role-change alert** (`kernel.role_changed`, `roleChangeAlerts`):
 *   `grant_role`, `revoke_role`, `set_app_role`, `remove_all_access` and an
 *   invite that grants at once stage one to each kernel administrator, or
 *   one to the adopter's ops address (`KERNEL_OPS_RECIPIENT`), naming who
 *   changed whose role on which app, its link the person's Authorization
 *   page.
 *
 * Both stage on the change's own unit through the kernel's staging port, so
 * a rollback leaves neither, and the kernel's drain delivers them
 * (`NTF-03`, `NTF-08c`). A row and its parameters carry labels and ids,
 * never an address (`NTF-01a`, `AUD-09`): a person with no name reads as
 * "someone", and the link names them.
 */

import { z } from "zod";
import { defineNotificationKind, fitNotificationLabel, fitNotificationSubject } from "@yourfriendaaron/capability";
import type { NotificationStagingPort, UnitHandle } from "@yourfriendaaron/capability";
import type { SqlClient } from "../db-client.js";
import { createAccessStore } from "../db/identity/access.js";
import { createKernelNotificationStaging } from "../db/identity/notification-staging.js";
import type { KernelAppDefinition } from "../identity/app-definition.js";
import { APP_OPEN_PATH_PREFIX, KERNEL_APP_LABEL, KERNEL_ROLE_LABELS } from "../identity/access-labels.js";
import { KERNEL_APP } from "../identity/scopes.js";

export { APP_OPEN_PATH_PREFIX, KERNEL_APP_LABEL, KERNEL_ROLE_LABELS };

/**
 * The recipient of the alert when the adopter names an ops address
 * (`NTF-01b`): never a subject, resolved by the kernel's lookup to that
 * address at send time, so the address is on no row.
 */
export const KERNEL_OPS_RECIPIENT = "ops:role_changes";

/** A person's Authorization page, where the alert's reader reviews the change. */
const PERSON_PAGE_PREFIX = "/admin/authorization/people";

/** Both kinds' time to live (`NTF-02`). */
export const ACCESS_NOTIFICATION_TTL_SECONDS = 7 * 24 * 3600;

/** At most this many app labels name a removal of all access; the rest are counted. */
export const ALERT_APP_LABELS_MAX = 10;

/** The resource types the two kinds' records are (`NTF-05`). */
const RECORD_TYPES = { app: "kernel.app", user: "kernel.user" } as const;

/** The most a label holds: a stored name or a definition's label is cut to it before staging. */
export const ACCESS_LABEL_MAX = 120;

const label = z.string().min(1).max(ACCESS_LABEL_MAX);

/**
 * A label as the kinds take it: control and format characters become spaces,
 * runs of space collapse, and the result is trimmed and cut to
 * `ACCESS_LABEL_MAX`; empty, it is the fallback. A name is written at each
 * sign-in from the identity provider, unbounded, so a long or odd one can
 * never refuse the staging and roll back the change it reports.
 */
export function accessLabel(raw: string | undefined, fallback: string): string {
  return fitNotificationLabel(raw, ACCESS_LABEL_MAX, fallback);
}

/** A subject cut to the renderer's limit, so two labels at the cap never quarantine a row. */
function fitSubject(subject: string): string {
  return fitNotificationSubject(subject);
}

/** `NTF-02`. The welcome: the app and role labels, and the link that signs the person in to the app. */
export const ACCESS_GRANTED = defineNotificationKind({
  name: "kernel.access_granted",
  channel: "email",
  data_class: "internal",
  required: { reason: "A person given access to an app learns of it, and of where to sign in, from this alone." },
  ttl_seconds: ACCESS_NOTIFICATION_TTL_SECONDS,
  parameters: z.strictObject({ app_label: label, role_label: label }),
  link_path: (recordId: string) => `${APP_OPEN_PATH_PREFIX}/${recordId}`,
  render: ({ app_label, role_label }) => ({
    subject: fitSubject(`You can now use ${app_label}`),
    text: `You were given the ${role_label} role in ${app_label}. Open the link below to sign in and start using it.`,
  }),
});

/** What changed, as the alert words it. */
export const ROLE_CHANGES = ["granted", "changed", "removed", "removed_app", "removed_all"] as const;
export type RoleChange = (typeof ROLE_CHANGES)[number];

const alertParameters = z.strictObject({
  actor_label: label,
  person_label: label,
  change: z.enum(ROLE_CHANGES),
  role_label: label.optional(),
  app_labels: z.array(label).min(1).max(ALERT_APP_LABELS_MAX),
  more_apps: z.number().int().min(0).max(1024),
});

function appsPhrase(labels: readonly string[], more: number): string {
  const named = labels.join(", ");
  return more === 0 ? named : `${named} and ${String(more)} more`;
}

function changeSentence(p: z.output<typeof alertParameters>): string {
  const app = appsPhrase(p.app_labels, p.more_apps);
  const role = p.role_label ?? "a role";
  switch (p.change) {
    case "granted":
      return `${p.actor_label} gave ${p.person_label} the ${role} role in ${app}.`;
    case "changed":
      return `${p.actor_label} changed ${p.person_label}'s role in ${app} to ${role}.`;
    case "removed":
      return `${p.actor_label} removed the ${role} role from ${p.person_label} in ${app}.`;
    case "removed_app":
      return `${p.actor_label} removed every role ${p.person_label} held in ${app}.`;
    case "removed_all":
      return `${p.actor_label} removed all of ${p.person_label}'s access, in ${app}.`;
  }
}

/** `NTF-02`. The alert: who changed whose role on which app, and the person's page. */
export const ROLE_CHANGED = defineNotificationKind({
  name: "kernel.role_changed",
  channel: "email",
  data_class: "internal",
  required: { reason: "Who may reach which app changed; the people answerable for access must learn of every change." },
  ttl_seconds: ACCESS_NOTIFICATION_TTL_SECONDS,
  parameters: alertParameters,
  link_path: (recordId: string) => `${PERSON_PAGE_PREFIX}/${recordId}`,
  render: (p) => ({
    subject: fitSubject(`Access changed for ${p.person_label} in ${appsPhrase(p.app_labels.slice(0, 1), p.app_labels.length - 1 + p.more_apps)}`),
    text: `${changeSentence(p)} If this change was not expected, review it on their page.`,
  }),
});

/** Both kinds, for the drain's list and the capabilities' `notifies`. */
export const ACCESS_NOTIFICATION_KINDS = [ACCESS_GRANTED, ROLE_CHANGED] as const;

/** Where the alert goes: every kernel administrator, or the one ops address. */
export type RoleChangeAlerts = "administrators" | { address: string };

/** The adopter's two switches; both absent stages nothing. */
export interface AccessNotificationSettings {
  /** `true` stages the welcome. */
  welcome?: boolean;
  /** Set, stages the alert to its recipients. */
  alerts?: RoleChangeAlerts;
}

/** The reads the alert needs, on the change's unit. */
export interface AccessNotificationReads {
  /** Every kernel administrator's subject. */
  kernelAdmins(): Promise<string[]>;
  /** The names the kernel holds for these subjects; one with none is absent. */
  namesOf(subjects: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

export interface AccessNotifier {
  /** A pending invite, made or renewed: the welcome to the invite (`NTF-01b`). */
  invited(tx: UnitHandle, invite: { inviteId: string; appName: string; roleName: string; at: Date }): Promise<void>;
  /** A grant that gave the person their first role on the app: the welcome to them. */
  firstRole(tx: UnitHandle, grant: { subject: string; appName: string; roleName: string; at: Date }): Promise<void>;
  /** A role change: the alert to its recipients. */
  roleChanged(
    tx: UnitHandle,
    change: { by: string; subject: string; change: RoleChange; apps: readonly string[]; roleName?: string; at: Date; ref: string },
  ): Promise<void>;
}

/** The app's label from its definition; the kernel's own, or "another app" for one no definition names. */
export function accessAppLabel(apps: readonly KernelAppDefinition[], appName: string): string {
  if (appName === KERNEL_APP) return KERNEL_APP_LABEL;
  return accessLabel(apps.find((app) => app.name === appName)?.label, "another app");
}

/** The role's label from its app's definition; "a role" for one no definition names. */
export function accessRoleLabel(apps: readonly KernelAppDefinition[], appName: string, roleName: string): string {
  const kernel = KERNEL_ROLE_LABELS[roleName];
  if (appName === KERNEL_APP && kernel !== undefined) return kernel;
  return accessLabel(apps.find((app) => app.name === appName)?.roles.find((role) => role.name === roleName)?.label, "a role");
}

/**
 * The notifier over the kernel's staging port, reading the adopter's
 * switches at each change so the configuration in force decides.
 */
export function createAccessNotifier(deps: {
  staging: NotificationStagingPort;
  settings: () => AccessNotificationSettings;
  apps: () => readonly KernelAppDefinition[];
  reads: (tx: UnitHandle) => AccessNotificationReads;
}): AccessNotifier {
  const welcome = async (tx: UnitHandle, recipient: string, appName: string, roleName: string, key: string): Promise<void> => {
    if (deps.settings().welcome !== true) return;
    const apps = deps.apps();
    await deps.staging.stage(tx, {
      kind: ACCESS_GRANTED,
      recipient_sub: recipient,
      record: { type: RECORD_TYPES.app, id: appName },
      parameters: { app_label: accessAppLabel(apps, appName), role_label: accessRoleLabel(apps, appName, roleName) },
      idempotency_key: key,
    });
  };
  return {
    invited: (tx, invite) =>
      welcome(tx, invite.inviteId, invite.appName, invite.roleName, `access_granted:${invite.inviteId}:${String(invite.at.getTime())}`),
    firstRole: (tx, grant) =>
      welcome(tx, grant.subject, grant.appName, grant.roleName, `access_granted:${grant.subject}:${grant.appName}:${String(grant.at.getTime())}`),
    async roleChanged(tx, change) {
      const alerts = deps.settings().alerts;
      if (alerts === undefined) return;
      const reads = deps.reads(tx);
      const recipients = alerts === "administrators" ? (await reads.kernelAdmins()).sort() : [KERNEL_OPS_RECIPIENT];
      if (recipients.length === 0) return;
      const names = await reads.namesOf([change.by, change.subject]);
      const apps = deps.apps();
      const labels = change.apps.map((app) => accessAppLabel(apps, app));
      const parameters = {
        actor_label: accessLabel(names.get(change.by), "Someone"),
        person_label: accessLabel(names.get(change.subject), "someone"),
        change: change.change,
        ...(change.roleName === undefined || change.apps.length !== 1
          ? {}
          : { role_label: accessRoleLabel(apps, change.apps[0]!, change.roleName) }),
        app_labels: labels.length === 0 ? [KERNEL_APP_LABEL] : labels.slice(0, ALERT_APP_LABELS_MAX),
        more_apps: Math.max(0, labels.length - ALERT_APP_LABELS_MAX),
      };
      for (const recipient of recipients) {
        await deps.staging.stage(tx, {
          kind: ROLE_CHANGED,
          recipient_sub: recipient,
          record: { type: RECORD_TYPES.user, id: change.subject },
          parameters,
          idempotency_key: `role_changed:${change.ref}:${String(change.at.getTime())}:${recipient}`,
        });
      }
    },
  };
}

/** A notifier that stages nothing: a declaration given no notifier. */
export const NO_ACCESS_NOTIFIER: AccessNotifier = {
  invited: async () => undefined,
  firstRole: async () => undefined,
  roleChanged: async () => undefined,
};

/** The kernel's notifier: its staging port on the change's unit, and the access store's reads there. */
export function kernelAccessNotifier(deps: {
  settings: () => AccessNotificationSettings;
  apps: () => readonly KernelAppDefinition[];
  now?: () => Date;
}): AccessNotifier {
  return createAccessNotifier({
    staging: createKernelNotificationStaging(deps.now),
    settings: deps.settings,
    apps: deps.apps,
    reads: (tx) => createAccessStore(tx.handle as SqlClient),
  });
}
