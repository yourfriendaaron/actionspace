/**
 * The briefings domain's hard delete (`DATA-20`): `erase_drafts` removes
 * every staged draft that cites a record or answers an address, whoever owns
 * it. A draft holds model text written from the cards it cites and the sender
 * line of the message it answers, so an erasure that promises a person's text
 * is gone reaches the drafts too.
 *
 * It is offered on no surface a user or a host reaches: `erase_person`
 * invokes it through `ctx.invoke`, as its caller, for the one person it
 * erases. It crosses owners by the table's erasure policies and never by the
 * visibility bypass: its unit names the citation key and the address, and
 * reads and removes the drafts that match them alone.
 */
import { z } from "zod";
import { CITATION_KEY_PATTERN, InternalError, KEY_KINDS } from "../../../../index.js";
import type { RegisteredCapability, Registry } from "../../../../index.js";
import { DRAFT } from "../../authz/visibility.js";
import { eraseDraftsOf } from "../../db/briefings/drafts.js";
import { SCOPES } from "../../scopes.js";

const EraseDraftsInput = z.strictObject({
  /** The citation key of the erased record, as a pack writes it. */
  cite: z.string().max(300).regex(CITATION_KEY_PATTERN),
  /** The erased person's address. */
  address: z
    .string()
    .min(3)
    .max(320)
    .refine((value) => KEY_KINDS.email.normalise(value) !== undefined, "Give an email address."),
});
const EraseDraftsOutput = z.object({ removed: z.number().int().min(0) });

export interface DraftErasureCapabilities {
  eraseDrafts: RegisteredCapability<typeof EraseDraftsInput, typeof EraseDraftsOutput>;
}

export function defineDraftErasure(registry: Registry): DraftErasureCapabilities {
  const eraseDrafts = registry.define({
    name: "erase_drafts",
    title: "Erase drafts",
    summary:
      "Remove for good every staged draft that cites a record or answers an address, whoever owns it and whether or not its send was confirmed. " +
      "A send a confirmation already staged is the effects port's and is not recalled.",
    required_scope: SCOPES.DRAFT_ERASE,
    visibility: {
      none: true,
      reason: "an erasure reaches every owner's drafts of one erased subject; the table's erasure policies admit those rows alone",
      reattest_by: "2027-10-01",
    },
    side_effects: ["destructive"],
    data_class: "confidential",
    resource_type: DRAFT,
    concurrency: { none: true, reason: "an erasure removes each matching draft whatever state it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    surfaces: ["job", "cli"],
    input: EraseDraftsInput,
    output: EraseDraftsOutput,
    handler: async (input, ctx) => {
      const address = KEY_KINDS.email.normalise(input.address);
      if (address === undefined) throw new InternalError("The erase_drafts input admitted an email address its key kind refuses.");
      const removed = await eraseDraftsOf(ctx.db, { cite: input.cite, address });
      ctx.auditExtra("briefings.drafts_removed", removed);
      return { removed };
    },
  });
  return { eraseDrafts };
}
