/**
 * The kernel's cloud-agent scope names and tenant (as-fsy); the capability
 * names are `AGENT_CAPABILITY_NAMES` beside their define blocks, where the
 * source-reach walk reads them. The director has approved
 * `kernel:cloud_agents.sponsor` and `kernel:agent_requests.create` (the
 * `kernel.agent_sponsor` role's two scopes); every other name here waits on the
 * director (ask list: new scope or capability names), so it is a placeholder
 * here and nowhere else; the scopes the capability package already names come
 * from its `AGENT_NAMES`.
 */

import { AGENT_NAMES } from "@yourfriendaaron/capability";

export const KERNEL_AGENT_NAMES = {
  scopes: {
    register_definition: AGENT_NAMES.scope_register_definition,
    manage_agents: AGENT_NAMES.scope_manage_agents,
    sponsor_agents: "kernel:cloud_agents.sponsor",
    create_request: AGENT_NAMES.scope_create_request,
    introspect_envelope: AGENT_NAMES.scope_introspect_envelope,
    open_envelope: AGENT_NAMES.scope_open_envelope,
    revoke_envelope: "kernel:agent_envelopes.revoke",
    /** Read the agent registry and what each cloud agent spent: `read_agent_spend`, `list_cloud_agents` (as-cxl). */
    read_registry: "kernel:agent_registry.read",
  },
  /** The one tenant: multi-tenant is out of this slice, so every envelope names it. */
  tenant: "default",
} as const;
