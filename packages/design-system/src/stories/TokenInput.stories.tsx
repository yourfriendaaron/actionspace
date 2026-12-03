/**
 * `TokenInput`: typed text becomes tokens on Enter, a comma, leaving the
 * field or submitting its form, and text it cannot take stays in the field,
 * flagged (`DSN-25`). Try typing a half address and pressing Send: the form
 * refuses with the text kept, never sends without it.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button, Stack } from "@carbon/react";
import { useState } from "react";
import { TokenInput, type TokenInputProps } from "../token-input.js";

const meta = {
  component: TokenInput,
  title: "Forms/TokenInput",
} satisfies Meta<typeof TokenInput>;

export default meta;
type Story = StoryObj<typeof meta>;

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validate = (token: string): string | undefined =>
  ADDRESS.test(token) ? undefined : `"${token}" is not an email address.`;

/** The contacts an app would offer as suggestions. */
const CONTACTS = ["ada@example.com", "alan@example.com", "grace@example.com", "katherine@example.com", "margaret@example.com"];

/** A send form holding its recipients, as an app's would. */
function Recipients(props: { initial: readonly string[]; suggestions?: readonly string[] }) {
  const [tokens, setTokens] = useState<readonly string[]>(props.initial);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <Stack gap={5}>
        <TokenInput
          id="recipients"
          labelText="To"
          helperText="Separate addresses with a comma."
          tokens={tokens}
          onChange={setTokens}
          validate={validate}
          {...(props.suggestions === undefined ? {} : { suggestions: props.suggestions })}
        />
        <div>
          <Button type="submit">Send</Button>
        </div>
      </Stack>
    </form>
  );
}

const ARGS: TokenInputProps = {
  id: "recipients",
  labelText: "To",
  tokens: [],
  onChange: () => {},
};

/** Nothing committed yet. */
export const Empty: Story = {
  args: ARGS,
  render: () => <Recipients initial={[]} />,
};

/** Two committed recipients and room for a third. */
export const WithTokens: Story = {
  args: ARGS,
  render: () => <Recipients initial={["ada@example.com", "alan@example.com"]} />,
};

/**
 * Known contacts offered while typing: "a" lists those containing it, less
 * Ada, already held; Down made the first one active, and Enter would add it.
 */
export const WithSuggestions: Story = {
  args: ARGS,
  render: () => <Recipients initial={["ada@example.com"]} suggestions={CONTACTS} />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("combobox", { name: "To" }), "a");
    await userEvent.keyboard("{ArrowDown}");
    await canvas.findByRole("option", { name: "alan@example.com", selected: true });
  },
};
