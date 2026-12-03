/**
 * `RecordSidePanel`: a record's panel at the inline end, on the drawer layer
 * under the header (`DSN-21`, `DSN-22`), handed the record to show or `null`
 * to close. It slides in the commit after it mounts and slides out over
 * Carbon's `$duration-moderate-02` with the last record drawn, inert. Close
 * it, then open it again from the row's button. Under an `AppHeader` it
 * starts where the header ends, below its second tab row when it has one.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button } from "@carbon/react";
import { useState } from "react";
import { AppHeader } from "../app-header.js";
import { RecordSidePanel } from "../record-overlays.js";

interface Person {
  name: string;
  email: string;
  role: string;
}

const ADA: Person = { name: "Ada Lovelace", email: "ada@example.com", role: "Finance operations" };

const meta = {
  component: RecordSidePanel<Person>,
  title: "Overlays/RecordSidePanel",
} satisfies Meta<typeof RecordSidePanel<Person>>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A screen that opens a person's record from their row, as an app's list does. */
function PersonRow(props: { initial: Person | null }) {
  const [shown, setShown] = useState<Person | null>(props.initial);
  return (
    <>
      <Button kind="tertiary" onClick={() => setShown(ADA)}>
        Open {ADA.name}
      </Button>
      <RecordSidePanel value={shown} heading={(person) => person.name} onRequestClose={() => setShown(null)}>
        {(person) => (
          <p>
            {person.role}, {person.email}
          </p>
        )}
      </RecordSidePanel>
    </>
  );
}

const ARGS = {
  value: ADA,
  heading: (person: Person) => person.name,
  children: (person: Person) => person.email,
  onRequestClose: () => {},
};

/** Open on a record; the close control slides it out, the row's button back in. */
export const OpenOnARecord: Story = {
  args: ARGS,
  render: () => <PersonRow initial={ADA} />,
};

const TABS = [
  { label: "Home", href: "#home" },
  { label: "People", href: "#people", current: true },
];

const PAGES = [
  { label: "Contacts", href: "#contacts", current: true },
  { label: "Companies", href: "#companies" },
];

/** The record opened under an app's header: its bar alone, or with the section's pages as a second row. */
function UnderHeader(props: { pages: boolean }) {
  return (
    <>
      <AppHeader brand={{ name: "crm", href: "#home" }} tabs={TABS} {...(props.pages ? { subTabs: PAGES } : {})} signOutAction="/sign-out" />
      <PersonRow initial={ADA} />
    </>
  );
}

/** Under the header's one 48px row, the panel starts where the bar ends. */
export const UnderTheHeader: Story = {
  args: ARGS,
  render: () => <UnderHeader pages={false} />,
};

/** Under a header with a second tab row, the panel starts below that row, its heading and close showing. */
export const UnderTheHeaderPages: Story = {
  args: ARGS,
  render: () => <UnderHeader pages />,
};
