/**
 * The role each unit of work assumes (`DATA-05`), as `role-split.sql` creates
 * them. A domain's write runs as its runtime role and its read as its
 * read-only role. The search capability reads as the search domain's runtime
 * role: that role alone holds the read views and the relationship columns its
 * permission check joins. The embedding fill writes as the same role, which
 * holds `UPDATE` on an entry's embedding and model id and on nothing else.
 * The briefing capability reads no table: its unit assumes the briefings
 * domain's read-only role and runs no statement, and the draft it stages is
 * written by `stage_draft` on a unit of its own, as the runtime role.
 */

export const ROLES = {
  owner: "briefing_migration_owner",
  invocation: "briefing_app_invocation",
  investors: "briefing_investors_runtime",
  investorsReader: "briefing_investors_reader",
  contacts: "briefing_contacts_runtime",
  contactsReader: "briefing_contacts_reader",
  clinical: "briefing_clinical_runtime",
  clinicalReader: "briefing_clinical_reader",
  briefings: "briefing_briefings_runtime",
  briefingsReader: "briefing_briefings_reader",
  search: "briefing_search_runtime",
  searchReader: "briefing_search_reader",
  drain: "briefing_outbox_drain",
  prune: "briefing_runtime_prune",
} as const;

const DOMAIN_ROLES: Readonly<Record<string, { runtime: string; reader: string }>> = {
  investors: { runtime: ROLES.investors, reader: ROLES.investorsReader },
  contacts: { runtime: ROLES.contacts, reader: ROLES.contactsReader },
  clinical: { runtime: ROLES.clinical, reader: ROLES.clinicalReader },
  briefings: { runtime: ROLES.briefings, reader: ROLES.briefingsReader },
  search: { runtime: ROLES.search, reader: ROLES.search },
};

/** What a `DomainHandles` binding asks for each unit. */
export function roleFor(args: { domain: string; read_only: boolean }): string {
  const roles = Object.hasOwn(DOMAIN_ROLES, args.domain) ? DOMAIN_ROLES[args.domain] : undefined;
  if (roles === undefined) throw new Error(`No database role is declared for the domain "${args.domain}".`);
  return args.read_only ? roles.reader : roles.runtime;
}
