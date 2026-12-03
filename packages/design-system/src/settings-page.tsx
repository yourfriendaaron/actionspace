/**
 * `SettingsPage`: the page a header's gear opens, one frame for every surface.
 * Carbon ships the controls a setting is made of and no page that orders them,
 * so each surface would order and head its settings its own way (`DSN-14`).
 *
 * Two sections, in this order: **You**, what a person sets for themselves (the
 * theme, the app's personal items, notification preferences where an app has
 * them), then **the app's name**, what applies to everyone in the app, passed
 * only when the person's role may change it. The surface fills the sections;
 * the frame owns their order, headings and layout on Carbon's `Grid`.
 */

import { Column, Grid, Heading, Section, Stack } from "@carbon/react";
import { useId, type ReactNode } from "react";

import { refuseEscapeHatches } from "./refusals.js";

export interface SettingsPageProps {
  /** The page's heading. */
  title: string;
  /** The person's own settings. */
  you: ReactNode;
  /** The app-wide settings, under the app's name; left out when the person's role may not change them. */
  app?: { name: string; content: ReactNode };
}

function SettingsSection(props: { heading: string; children: ReactNode }): ReactNode {
  const id = useId();
  return (
    <Section as="section" aria-labelledby={id}>
      <Stack gap={5}>
        <Heading id={id} className="cds--type-heading-03">
          {props.heading}
        </Heading>
        {props.children}
      </Stack>
    </Section>
  );
}

export function SettingsPage(props: SettingsPageProps): ReactNode {
  refuseEscapeHatches("SettingsPage", props);
  return (
    <Section as="div" level={1}>
      <Grid>
        <Column sm={4} md={8} lg={10}>
          <Stack gap={8}>
            <Heading className="cds--type-heading-04">{props.title}</Heading>
            <SettingsSection heading="You">{props.you}</SettingsSection>
            {props.app === undefined ? null : (
              <SettingsSection heading={props.app.name}>{props.app.content}</SettingsSection>
            )}
          </Stack>
        </Column>
      </Grid>
    </Section>
  );
}
