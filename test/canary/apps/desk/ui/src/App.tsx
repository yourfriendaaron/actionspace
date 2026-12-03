/** Desk's one screen: a note form and the notes' actions, with the settings page loaded on its tab. */

import { Button, InlineLoading, OverflowMenu, OverflowMenuItem, Stack, Tab, TabList, TabPanel, TabPanels, Tabs, TextInput } from "@carbon/react";
import { DesignSystemProvider } from "@yourfriendaaron/design-system";
import { lazy, Suspense, useState } from "react";
import type { FormEvent, ReactNode } from "react";

const Settings = lazy(() => import("./pages/settings.js"));

function Notes(): ReactNode {
  const [draft, setDraft] = useState("");
  const [notes, setNotes] = useState<readonly string[]>([]);

  function add(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (draft.trim() === "") return;
    setNotes([...notes, draft.trim()]);
    setDraft("");
  }

  return (
    <Stack gap={5}>
      <form onSubmit={add}>
        <Stack gap={5}>
          <TextInput id="note" labelText="Note" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <Button type="submit" kind="primary">
            Add note
          </Button>
        </Stack>
      </form>
      <OverflowMenu aria-label="Note actions" iconDescription="Note actions">
        <OverflowMenuItem itemText="Clear notes" onClick={() => setNotes([])} />
        <OverflowMenuItem itemText="Copy last note" disabled={notes.length === 0} />
      </OverflowMenu>
      <ul>
        {notes.map((note, index) => (
          <li key={`${String(index)}-${note}`}>{note}</li>
        ))}
      </ul>
    </Stack>
  );
}

export function App(): ReactNode {
  const [selected, setSelected] = useState(0);
  return (
    <DesignSystemProvider>
      <main>
        <h1>Desk</h1>
        <Tabs selectedIndex={selected} onChange={({ selectedIndex }) => setSelected(selectedIndex)}>
          <TabList aria-label="Desk">
            <Tab>Notes</Tab>
            <Tab>Settings</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>
              <Notes />
            </TabPanel>
            <TabPanel>
              {selected === 1 ? (
                <Suspense fallback={<InlineLoading description="Loading settings" />}>
                  <Settings />
                </Suspense>
              ) : null}
            </TabPanel>
          </TabPanels>
        </Tabs>
      </main>
    </DesignSystemProvider>
  );
}
