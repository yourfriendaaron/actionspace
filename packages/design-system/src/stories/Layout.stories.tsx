import {
  Column,
  Content,
  Grid,
  Header,
  HeaderMenuItem,
  HeaderName,
  HeaderNavigation,
  Heading,
  Section,
  SideNav,
  SideNavItems,
  SideNavLink,
  Stack,
} from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useSyncExternalStore } from "react";

/** Carbon's `lg` breakpoint, where the UI Shell shows its side nav beside the content. */
const WIDE = "(min-width: 66rem)";

/** Outside render, so `useSyncExternalStore` keeps one subscription rather than resubscribing each render. */
function subscribeWide(change: () => void): () => void {
  const query = window.matchMedia(WIDE);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}

const wideNow = (): boolean => window.matchMedia(WIDE).matches;

const wideOnServer = (): boolean => true;

function useWide(): boolean {
  return useSyncExternalStore(subscribeWide, wideNow, wideOnServer);
}

/**
 * The app frame and page layout, both Carbon's (`DSN-14`): the UI Shell for the
 * frame, `Grid`/`Column` for the page, no in-house layout primitives. Vertical
 * rhythm is a `Stack` gap, never a margin. Links are inert: this is a frame.
 * Below Carbon's `lg` the side nav is left out, as Carbon leaves out the
 * header navigation there, so the frame fits a phone (`DSN-21`); an app gives
 * a phone its sections through `HeaderMenuButton`.
 */
function ConsoleFrame() {
  const wide = useWide();
  return (
    <>
      <Header aria-label="Actionspace operator console">
        <HeaderName href="#" prefix="">
          Actionspace console
        </HeaderName>
        <HeaderNavigation aria-label="Console sections">
          <HeaderMenuItem href="#" isCurrentPage>
            Registry
          </HeaderMenuItem>
          <HeaderMenuItem href="#">Audit</HeaderMenuItem>
          <HeaderMenuItem href="#">Grants</HeaderMenuItem>
        </HeaderNavigation>
      </Header>
      {wide && (
        <SideNav aria-label="Console sections" isFixedNav expanded>
          <SideNavItems>
            <SideNavLink href="#" isActive>
              Registry
            </SideNavLink>
            <SideNavLink href="#">Audit</SideNavLink>
            <SideNavLink href="#">Grants</SideNavLink>
            <SideNavLink href="#">Service principals</SideNavLink>
          </SideNavItems>
        </SideNav>
      )}
      <Content>
        <Stack orientation="vertical" gap={6}>
          <Grid>
            <Column sm={4} md={8} lg={16}>
              <Stack orientation="vertical" gap={5}>
                <Section level={1}>
                  <Heading>Capability registry</Heading>
                </Section>
                <p>
                  Every capability the platform serves, read from the committed
                  registry snapshot. Select one to see its scopes, its side
                  effects and the states it can fail in.
                </p>
              </Stack>
            </Column>
          </Grid>
          <Grid>
            <Column sm={4} md={4} lg={8}>
              <Stack orientation="vertical" gap={3}>
                <Section level={2}>
                  <Heading>Destructive capabilities</Heading>
                </Section>
                <p>
                  Capabilities that can remove data, listed first so the risk is
                  in front of a reader rather than behind a filter.
                </p>
              </Stack>
            </Column>
            <Column sm={4} md={4} lg={8}>
              <Stack orientation="vertical" gap={3}>
                <Section level={2}>
                  <Heading>Frozen by an operator</Heading>
                </Section>
                <p>
                  The capabilities a freeze is currently refusing, with the row
                  that records when it was thrown.
                </p>
              </Stack>
            </Column>
          </Grid>
        </Stack>
      </Content>
    </>
  );
}

const meta = {
  title: "Design system/Layout",
  component: ConsoleFrame,
  parameters: {
    docs: {
      description: {
        component:
          "The UI Shell (`Header`, `SideNav`, `Content`) with a `Grid`/`Column` page inside it. No primitives ship; the story is the demonstration (`DSN-14`).",
      },
    },
  },
} satisfies Meta<typeof ConsoleFrame>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Console: Story = {
  render: () => <ConsoleFrame />,
};
