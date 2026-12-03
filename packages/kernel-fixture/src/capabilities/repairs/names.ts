/**
 * Every name the fixture's `repairs` app puts on the wire, in the registry
 * or in the kernel: its app, scopes, relation, resource types, capabilities
 * and the contractor vendor's effect provider, for journey J3 (as-snp.8).
 * The contacts domain's own names (`stage_contact_message`,
 * `record_inbound_delivery`, `read_inbound_contact_message`,
 * `contacts.contact`) are the core's.
 */
export const REPAIRS_NAMES = {
  /** The app: its scope prefix, audit `app` and tool prefix (`MCP-02`). */
  app: "repairs",
  /** Its scopes, `<app>:<action>`; the contacts domain's are `repairs:contacts.<action>`. */
  scope_book: "repairs:book",
  scope_contacts_read: "repairs:contacts.read",
  scope_contacts_write: "repairs:contacts.write",
  scope_contacts_consent: "repairs:contacts.consent",
  scope_contacts_message: "repairs:contacts.message",
  scope_contacts_inbound: "repairs:contacts.inbound",
  scope_contacts_deliver: "repairs:contacts.deliver",
  /** The role that confirms a cloud agent's staged message (`CAP-30c`): the coordinator. */
  role_coordinator: "repairs.coordinator",
  /** The relation a contact's rows hold for the people who manage the tenant (`AUTHZ-10`). */
  relation_manager: "contact_manager",
  /** Resource types, `<domain>.<resource>`. */
  resource_contact: "contacts.contact",
  resource_booking: "repairs.booking",
  /** Capabilities. */
  book_contractor: "book_contractor",
  /** The contact message kind the agent replies with. */
  kind_visit_booked: "repairs.visit_booked",
  /** The scripted contractor vendor's effect provider. */
  contractor_provider: "contractor_vendor",
  /** The service principal the webhook route and the dispatch drain run under. */
  service_sub: "svc_repairs",
} as const;

/** `<app>.<capability>`: how an envelope, a mandate and an agent definition name a capability. */
export function repairsQualified(capability: string): string {
  return `${REPAIRS_NAMES.app}.${capability}`;
}
