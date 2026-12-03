/**
 * `FilterBar`: a page's filter controls in one row, with the count they
 * leave at its end, and the filters in force as removable tags with "Clear
 * filters". The controls are Carbon's, at the small size; the page owns
 * their state, as this story does.
 */

import { useState, type ReactNode } from "react";
import { Dropdown, MultiSelect } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { FilterBar, type AppliedFilter } from "../filter-bar.js";

const PERIODS = ["Last 12 months", "This quarter", "Last quarter", "This year"];
const REGIONS = ["EMEA", "Americas", "Asia Pacific"];
const STATUSES = ["Paid", "Open", "Overdue", "Disputed"];

/** A page's filters: its own state, read back as the applied tags. */
function InvoiceFilters(props: { regions: readonly string[]; statuses: readonly string[]; count: string }): ReactNode {
  const [period, setPeriod] = useState(PERIODS[0]!);
  const [regions, setRegions] = useState<string[]>([...props.regions]);
  const [statuses, setStatuses] = useState<string[]>([...props.statuses]);
  const applied: AppliedFilter[] = [
    ...(regions.length === 0 ? [] : [{ id: "region", label: `Region: ${regions.join(", ")}`, onRemove: () => setRegions([]) }]),
    ...(statuses.length === 0 ? [] : [{ id: "status", label: `Status: ${statuses.join(", ")}`, onRemove: () => setStatuses([]) }]),
  ];
  return (
    <FilterBar
      label="Invoice filters"
      applied={applied}
      onClearAll={() => {
        setRegions([]);
        setStatuses([]);
      }}
      summary={props.count}
    >
      <Dropdown
        id="period"
        type="inline"
        size="sm"
        titleText="Period"
        label="Period"
        items={PERIODS}
        selectedItem={period}
        onChange={({ selectedItem }) => setPeriod(selectedItem ?? PERIODS[0]!)}
      />
      <MultiSelect
        id="region"
        type="inline"
        size="sm"
        titleText="Region"
        label="All"
        items={REGIONS}
        selectedItems={regions}
        onChange={({ selectedItems }) => setRegions(selectedItems ?? [])}
      />
      <MultiSelect
        id="status"
        type="inline"
        size="sm"
        titleText="Status"
        label="All"
        items={STATUSES}
        selectedItems={statuses}
        onChange={({ selectedItems }) => setStatuses(selectedItems ?? [])}
      />
    </FilterBar>
  );
}

const meta = {
  component: InvoiceFilters,
  title: "Patterns/FilterBar",
} satisfies Meta<typeof InvoiceFilters>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Nothing applied: the controls and the count alone, no empty band under them. */
export const NothingApplied: Story = {
  args: { regions: [], statuses: [], count: "412 invoices" },
};

/** Two categories applied: one tag each, reading as a sentence, and "Clear filters". */
export const Applied: Story = {
  args: { regions: ["EMEA", "Americas"], statuses: ["Overdue", "Disputed"], count: "38 invoices" },
};
