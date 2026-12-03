/** Desk's settings page, loaded with import() when its tab opens, so it stays out of the first load (DSN-28). */

import { Checkbox, Select, SelectItem, Stack, Toggle } from "@carbon/react";
import type { ReactNode } from "react";

export default function Settings(): ReactNode {
  return (
    <Stack gap={5}>
      <h2>Settings</h2>
      <Select id="density" labelText="Row density" defaultValue="normal">
        <SelectItem value="compact" text="Compact" />
        <SelectItem value="normal" text="Normal" />
      </Select>
      <Toggle id="digest" labelText="Daily digest" labelA="Off" labelB="On" />
      <Checkbox id="archived" labelText="Show archived notes" />
    </Stack>
  );
}
