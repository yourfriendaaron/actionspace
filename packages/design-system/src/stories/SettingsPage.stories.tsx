/**
 * `SettingsPage`: the page a header's gear opens. You first, then the app's
 * section, present only for a person whose role may change it. The controls
 * are the surface's, here Carbon's own; the frame owns the order and headings.
 */

import { RadioButton, RadioButtonGroup, Toggle } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";

import { SettingsPage } from "../settings-page.js";

const meta = {
  component: SettingsPage,
  title: "Shell/SettingsPage",
} satisfies Meta<typeof SettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

const THEME_CHOICE = (
  <RadioButtonGroup legendText="Theme" name="theme" defaultSelected="system" orientation="vertical">
    <RadioButton labelText="System" value="system" id="theme-system" />
    <RadioButton labelText="Light" value="light" id="theme-light" />
    <RadioButton labelText="Dark" value="dark" id="theme-dark" />
  </RadioButtonGroup>
);

/** A person whose role may not change the app's settings: their own section alone. */
export const YouOnly: Story = {
  args: {
    title: "Settings",
    you: THEME_CHOICE,
  },
};

/** A person who may change the app's settings: You, then the app's section under its name. */
export const YouAndApp: Story = {
  args: {
    title: "Settings",
    you: THEME_CHOICE,
    app: {
      name: "admin",
      content: (
        <Toggle
          id="approvals-required"
          labelText="Approvals"
          labelA="A new app is live at once"
          labelB="A new app waits for approval"
          defaultToggled
        />
      ),
    },
  },
};
