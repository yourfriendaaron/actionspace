/**
 * The design system's `AgentProse`, split: `buildAppUi` puts this module
 * where `../agent-prose.tsx` would be, so the Markdown parser loads in a chunk
 * of its own (`./split.ts`). Until it has loaded, the reply draws as plain
 * paragraphs at the reply's type size, every line break kept and nothing read
 * as markup, so a reply on the first screen is never blank and its text never
 * moves more than its markup does when the parser lands. A streamed reply
 * keeps streaming through the swap: both draw from the same `text` prop.
 */
import { PlainProse, proseLevel, replyText, type AgentProseProps } from "../agent-prose-base.js";
import { SPLIT_PLACEHOLDER, splitComponent } from "./split.js";

/** The reply as plain paragraphs, its props checked as `AgentProse` checks them. */
function ProsePlaceholder(props: AgentProseProps) {
  proseLevel(props);
  return (
    <div data-cf="agent-prose" {...{ [SPLIT_PLACEHOLDER]: "" }}>
      <PlainProse text={replyText(props)} />
    </div>
  );
}

/**
 * `AgentProse`, loaded from its own chunk; the reply as plain paragraphs until
 * then. Marked pure, so a page importing only `ExternalText`, which shares
 * this module's importer, neither bundles nor prefetches the parser.
 */
export const AgentProse = /* @__PURE__ */ splitComponent<AgentProseProps>(
  async () => ({ default: (await import("../agent-prose.js")).AgentProse }),
  ProsePlaceholder,
);
