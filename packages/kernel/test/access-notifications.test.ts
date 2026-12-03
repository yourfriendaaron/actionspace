/**
 * The access notifications' labels and rendering: a stored name or a
 * definition's label is cleaned and cut to the kinds' cap before staging, and
 * every kind renders at the cap without passing the subject limit, so no row
 * is quarantined for length.
 */

import { describe, expect, it } from "vitest";
import { NOTIFICATION_SUBJECT_MAX, renderNotification } from "@yourfriendaaron/capability";
import type { NotificationKind } from "@yourfriendaaron/capability";
import { ACCESS_GRANTED, ACCESS_LABEL_MAX, ALERT_APP_LABELS_MAX, ROLE_CHANGED, accessLabel } from "../src/domain/access-notifications.js";

const ORIGIN = "https://kernel.fixture.test";
const AT_CAP = "x".repeat(ACCESS_LABEL_MAX);

describe("accessLabel", () => {
  it("turns control and format characters into spaces, collapses space, trims and cuts to the cap", () => {
    expect(accessLabel("  Ada\u0007​Lovelace\n ", "someone")).toBe("Ada Lovelace");
    expect(accessLabel("y".repeat(150), "someone")).toHaveLength(ACCESS_LABEL_MAX);
  });

  it("falls back when nothing printable is left, or nothing was given", () => {
    expect(accessLabel("\u0000‎ ", "someone")).toBe("someone");
    expect(accessLabel(undefined, "Someone")).toBe("Someone");
  });
});

describe("rendering at the label cap", () => {
  it("keeps the welcome's and the alert's subjects within the subject limit", () => {
    const welcome = renderNotification(ACCESS_GRANTED as unknown as NotificationKind, {
      parameters: { app_label: AT_CAP, role_label: AT_CAP },
      record_id: "notes",
      origin: ORIGIN,
    });
    expect(welcome.subject.length).toBeLessThanOrEqual(NOTIFICATION_SUBJECT_MAX);
    const alert = renderNotification(ROLE_CHANGED as unknown as NotificationKind, {
      parameters: {
        actor_label: AT_CAP,
        person_label: AT_CAP,
        change: "removed_all",
        app_labels: Array.from({ length: ALERT_APP_LABELS_MAX }, () => AT_CAP),
        more_apps: 1024,
      },
      record_id: "usr_person",
      origin: ORIGIN,
    });
    expect(alert.subject.length).toBeLessThanOrEqual(NOTIFICATION_SUBJECT_MAX);
    expect(alert.subject.endsWith("…")).toBe(true);
    expect(alert.text).toContain(AT_CAP);
  });
});
