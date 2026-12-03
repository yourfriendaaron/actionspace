/**
 * The kernel admin's settings page, `/admin/settings`, the page the header's
 * gear opens: the design system's `SettingsPage` inside the admin frame, no
 * tab current. Its You section holds the theme choice (Match device, Light,
 * Dark, as the header's Theme control words them), a same-origin form POST
 * to `PAGE_THEME_PATH` that returns here, so it
 * needs no script; the current choice is pressed. The choices share one
 * width, one under another on a phone and side by side from `md` up
 * (`admin-equal-buttons`). The kernel has no
 * settings that apply to everyone, so the page has no app section.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 */

import { Button, FormGroup, Stack } from "@carbon/react";
import { SettingsPage, THEME_CHOICE_LABELS } from "@yourfriendaaron/design-system";
import { ADMIN_SETTINGS_PATH, adminDocument } from "./admin-shell.js";
import type { AdminNavItem } from "./admin-shell.js";
import { AdminColumn, AdminPageRefusal } from "./home-page.js";
import type { HomePageRefusal } from "./home-page.js";
import { PAGE_THEME_PATH, PAGE_THEMES, currentPageTheme } from "./page-theme.js";

function ThemeChoice() {
  const current = currentPageTheme();
  return (
    <form method="post" action={PAGE_THEME_PATH}>
      <input type="hidden" name="return" value={ADMIN_SETTINGS_PATH} />
      <FormGroup legendText="Theme">
        <Stack gap={5}>
          <p className="cds--type-body-01">Match device follows your device&apos;s light or dark setting.</p>
          {/* One width for the three; stacked below `md`, where a row is wider than a phone (`DSN-21`). */}
          <div className="admin-equal-buttons">
            {PAGE_THEMES.map((theme) => (
              <Button
                key={theme}
                type="submit"
                name="theme"
                value={theme}
                kind={theme === current ? "primary" : "tertiary"}
                size="md"
                aria-pressed={theme === current}
              >
                {THEME_CHOICE_LABELS[theme]}
              </Button>
            ))}
          </div>
        </Stack>
      </FormGroup>
    </form>
  );
}

/** The settings page as one HTML document. */
export function settingsPage(nav?: readonly AdminNavItem[]): string {
  return adminDocument({
    nav,
    title: "Settings",
    active: "settings",
    children: <SettingsPage title="Settings" you={<ThemeChoice />} />,
  });
}

/** The page when the person may not see it, or their session ended: Home's refusal. */
export function settingsRefusalPage(refusal: HomePageRefusal, nav?: readonly AdminNavItem[]): string {
  return adminDocument({
    nav,
    title: "Settings",
    active: "settings",
    children: (
      <AdminColumn>
        <AdminPageRefusal refusal={refusal} />
      </AdminColumn>
    ),
  });
}
