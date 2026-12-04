/**
 * The kernel admin's settings page, `/admin/settings`, the page the header's
 * gear opens: the design system's `SettingsPage` inside the admin frame, no
 * tab current. Its You section holds the theme choice (Match device, Light,
 * Dark, as the header's Theme control words them), a same-origin form POST
 * to `PAGE_THEME_PATH` that returns here, so it
 * needs no script; the current choice is pressed. The choices share one
 * width, one under another on a phone and side by side from `md` up
 * (`admin-equal-buttons`). Its app section, under the product's name, links
 * to the model credentials page, the kernel's one setting that applies to
 * everyone; it is left out when that area is not served or the person may not
 * open the page, which is to hold the read scope its GET requires (the write
 * scope alone shows no link). That page has no top tab: the header holds seven
 * tabs at 1280 px wide, and an eighth clips.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 */

import { Button, FormGroup, Link, Stack } from "@carbon/react";
import { SettingsPage, THEME_CHOICE_LABELS } from "@yourfriendaaron/design-system";
import { ADMIN_MODEL_CREDENTIALS_PATH, ADMIN_SETTINGS_PATH, adminDocument } from "./admin-shell.js";
import { kernelSurfaces } from "./config.js";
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

function KernelSettings() {
  return (
    <Stack gap={3}>
      <Link href={ADMIN_MODEL_CREDENTIALS_PATH}>Model credentials</Link>
      <p className="cds--type-body-01">Rotate the keys your apps call their model providers with, and see which apps use the current one.</p>
    </Stack>
  );
}

/** The settings page as one HTML document; `modelCredentials` shows the app section's link to that page, for a person who may open it (holds the read scope). */
export function settingsPage(nav?: readonly AdminNavItem[], modelCredentials = false): string {
  return adminDocument({
    nav,
    title: "Settings",
    active: "settings",
    children: (
      <SettingsPage
        title="Settings"
        you={<ThemeChoice />}
        {...(modelCredentials ? { app: { name: kernelSurfaces().productName, content: <KernelSettings /> } } : {})}
      />
    ),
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
