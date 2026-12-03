import {
  Button,
  Column,
  Grid,
  Heading,
  Section,
  Stack,
  StructuredListBody,
  StructuredListCell,
  StructuredListHead,
  StructuredListRow,
  StructuredListWrapper,
  Tag,
} from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";

/**
 * `DSN-12`: audiences differ only in how densely the same components are
 * placed, using Carbon's size props, `isCondensed` and compact type tokens.
 * The two panels are written out literally: density is chosen where the
 * composition is written, so no component has a `density` prop.
 */
const JOBS = [
  {
    action: "billing.capture_payment",
    started: "09:12",
    result: "Succeeded",
    tag: "green",
  },
  {
    action: "crm.sync_firms",
    started: "09:10",
    result: "Running",
    tag: "blue",
  },
  {
    action: "audit.export_range",
    started: "08:58",
    result: "Failed",
    tag: "red",
  },
] as const;

/** The operator reading: job queues, the registry, the audit console. */
function OperatorSurface() {
  return (
    <Stack orientation="vertical" gap={5}>
      <Section level={3}>
        <Heading className="cds--type-heading-compact-01">
          Job queue — operator surface
        </Heading>
      </Section>
      <p className="cds--type-body-compact-01">
        Density is chosen by the surface. This one is read in bulk, so the same
        components are placed with the small size prop and the compact type
        tokens.
      </p>
      <StructuredListWrapper isCondensed aria-label="Recent jobs">
        <StructuredListHead>
          <StructuredListRow head>
            <StructuredListCell head>Job</StructuredListCell>
            <StructuredListCell head>Started</StructuredListCell>
            <StructuredListCell head>Result</StructuredListCell>
          </StructuredListRow>
        </StructuredListHead>
        <StructuredListBody>
          {JOBS.map((job) => (
            <StructuredListRow key={job.action}>
              <StructuredListCell>{job.action}</StructuredListCell>
              <StructuredListCell>{job.started}</StructuredListCell>
              <StructuredListCell>
                <Tag size="sm" type={job.tag}>
                  {job.result}
                </Tag>
              </StructuredListCell>
            </StructuredListRow>
          ))}
        </StructuredListBody>
      </StructuredListWrapper>
      <Button size="sm">Refresh</Button>
    </Stack>
  );
}

/** The decision reading: somebody arrives to read a summary and decide. */
function DecisionSurface() {
  return (
    <Stack orientation="vertical" gap={5}>
      <Section level={3}>
        <Heading>Job queue — decision surface</Heading>
      </Section>
      <p>
        The same content at Carbon's default density. Comfortable is the
        default and the compact spelling is the deliberate one, so a surface is
        dense because somebody chose it.
      </p>
      <StructuredListWrapper aria-label="Recent jobs">
        <StructuredListHead>
          <StructuredListRow head>
            <StructuredListCell head>Job</StructuredListCell>
            <StructuredListCell head>Started</StructuredListCell>
            <StructuredListCell head>Result</StructuredListCell>
          </StructuredListRow>
        </StructuredListHead>
        <StructuredListBody>
          {JOBS.map((job) => (
            <StructuredListRow key={job.action}>
              <StructuredListCell>{job.action}</StructuredListCell>
              <StructuredListCell>{job.started}</StructuredListCell>
              <StructuredListCell>
                <Tag type={job.tag}>{job.result}</Tag>
              </StructuredListCell>
            </StructuredListRow>
          ))}
        </StructuredListBody>
      </StructuredListWrapper>
      <Button>Refresh</Button>
    </Stack>
  );
}

function DensityPair() {
  return (
    <Grid narrow>
      <Column sm={4} md={4} lg={8}>
        <OperatorSurface />
      </Column>
      <Column sm={4} md={4} lg={8}>
        <DecisionSurface />
      </Column>
    </Grid>
  );
}

const meta = {
  title: "Design system/Density",
  component: DensityPair,
  parameters: {
    docs: {
      description: {
        component:
          "The same job queue at two densities (`DSN-12`): smaller size props, `isCondensed`, and the `heading-compact`/`body-compact` type tokens on the operator surface; Carbon's defaults on the decision surface. No component branches on density, and none gains a `density` prop.",
      },
    },
  },
} satisfies Meta<typeof DensityPair>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Density: Story = {
  render: () => <DensityPair />,
};
