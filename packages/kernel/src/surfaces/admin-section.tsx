/**
 * The admin pages' one section frame. Every section below a page's title
 * holds its heading inside its own surface: a table section in Carbon's
 * `TableContainer`, and every other section (a form, a panel, a list) in a
 * `Tile` whose heading sits at the same inset and type level as a
 * `TableContainer`'s title. A page's title, description and page-wide
 * controls stay on the page.
 *
 * An empty section is its title and one quiet line, in the same frame as the
 * table it stands for.
 */

import { Heading, Section, Stack, TableContainer, Tile } from "@carbon/react";
import type { ReactNode } from "react";

/** A section that is not a table: its heading, an optional description and its content in one tile. */
export function SectionTile({
  title,
  description,
  aside,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** Beside the heading, wrapping under it on a narrow screen: a link or a control. */
  aside?: ReactNode;
  className?: string;
  children?: ReactNode;
}): ReactNode {
  const head =
    aside === undefined ? (
      <Heading className="cds--type-heading-03">{title}</Heading>
    ) : (
      <div className="admin-panel-head">
        <Heading className="cds--type-heading-03">{title}</Heading>
        {aside}
      </div>
    );
  return (
    <Section className={className === undefined ? "admin-section" : `admin-section ${className}`}>
      <Tile>
        <Stack gap={5}>
          {description === undefined ? (
            head
          ) : (
            <Stack gap={2}>
              {head}
              <p className="admin-section__description">{description}</p>
            </Stack>
          )}
          {children}
        </Stack>
      </Tile>
    </Section>
  );
}

/**
 * A section with nothing to list: its title and one quiet line saying what
 * would be here and how the first one arrives, in its table's frame.
 */
export function EmptySection({ title, line, className }: { title: string; line: string; className?: string }): ReactNode {
  return <TableContainer title={title} description={line} {...(className === undefined ? {} : { className })} />;
}
