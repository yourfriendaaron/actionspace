/**
 * `RecordModal`: Carbon's modal, handed a record to show or `null` to close
 * (`DSN-22`). It opens the commit after it mounts, so Carbon's enter runs,
 * and keeps the last record drawn, inert, through Carbon's exit. Close it,
 * then open it again from the row's button: it fades and lifts both ways.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button } from "@carbon/react";
import { useState } from "react";
import { RecordModal } from "../record-overlays.js";

interface Person {
  name: string;
  email: string;
  role: string;
}

const ADA: Person = { name: "Ada Lovelace", email: "ada@example.com", role: "Finance operations" };

const meta = {
  component: RecordModal<Person>,
  title: "Overlays/RecordModal",
} satisfies Meta<typeof RecordModal<Person>>;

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
      <RecordModal
        value={shown}
        modalHeading={(person) => person.name}
        modalLabel="Person"
        passiveModal
        onRequestClose={() => setShown(null)}
      >
        {(person) => (
          <p>
            {person.role}, {person.email}
          </p>
        )}
      </RecordModal>
    </>
  );
}

/** Open on a record; the close control plays Carbon's exit, the row's button its enter. */
export const OpenOnARecord: Story = {
  args: {
    value: ADA,
    modalHeading: (person: Person) => person.name,
    passiveModal: true,
    children: (person: Person) => person.email,
  },
  render: () => <PersonRow initial={ADA} />,
};
