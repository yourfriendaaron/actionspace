import { Button, Form, FormGroup, Select, SelectItem, TextInput } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";

/**
 * A plain Carbon form fragment, proving the workbench loads: components render,
 * the theme switch repaints them, and self-hosted Plex is the type on screen.
 */
function DeployCapabilityForm() {
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <FormGroup legendText="Deploy a capability">
        <TextInput
          id="capability-name"
          labelText="Capability name"
          placeholder="invoices.create"
        />
        <Select id="capability-scope" labelText="Required scope" defaultValue="read">
          <SelectItem value="read" text="Read" />
          <SelectItem value="write" text="Write" />
        </Select>
      </FormGroup>
      <Button type="submit">Deploy</Button>
    </Form>
  );
}

const meta = {
  title: "Design system/Demo form",
  component: DeployCapabilityForm,
} satisfies Meta<typeof DeployCapabilityForm>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};
