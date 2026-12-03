/**
 * The machine grant reconcile (`IDN-11`): each committed list the
 * composition's identity configuration names (`machineGrants`) is applied in
 * place to the principal it names, at the deploy's reconcile, and each change
 * writes one audit row carrying the old and new lists in the same transaction
 * (`AUD-10`). Neither the client nor the principal is replaced, so no host
 * takes a new secret.
 *
 * - It applies only what the composition commits: a principal no list names
 *   keeps its scopes, and nothing is created. A list whose principal is not
 *   provisioned yet is reported `absent` and applied once it is.
 * - A revoked principal is never written: revoke is terminal. A suspended one
 *   is written; suspend stops minting, not the grant.
 * - Widening an agent client's list is the director's word (`WF-08`), given
 *   on the change that commits it; narrowing holds from the next mint. An
 *   agent client minting after a widen keeps its old scopes until the person
 *   approves the new ones (`JWT-17`, `protocol/token.ts`).
 * - After the lists are applied, the coverage report names each agent tool
 *   an agent client's grant does not reach (`identity/coverage.ts`).
 */

import { appendAuditEntry, machineGrantEnvelope } from "./audit.js";
import type { AuditStore } from "./audit.js";
import { createMachineGrantStore } from "../db/identity/machine-grants.js";
import type { MachineGrantPrincipal, MachineGrantStore } from "../db/identity/machine-grants.js";
import { grantCoverage } from "../identity/coverage.js";
import type { CoverageGap } from "../identity/coverage.js";
import { connectorDefinitions } from "../identity/connector.js";
import { kernelIdentity } from "../identity/policy.js";
import type { MachineGrantDefinition } from "../identity/policy.js";
import { prefixedId } from "../id/ulid.js";
import { newRequestId } from "../ids.js";

export { createMachineGrantStore };
export type { MachineGrantPrincipal, MachineGrantStore };
export type { CoverageGap };

/** What one committed list did to one principal. */
export interface MachineGrantChange {
  /** `connector:<name>` or `app:<name>`. */
  target: string;
  /** Absent when no principal stands for the target yet. */
  principalId?: string;
  outcome: "applied" | "unchanged" | "absent" | "revoked";
  added: string[];
  removed: string[];
  /** The change's audit row, for an `applied` one. */
  auditEnvelopeId?: string;
}

export interface MachineGrantReport {
  changes: MachineGrantChange[];
  gaps: CoverageGap[];
}

export interface ReconcileMachineGrantsDeps {
  store: MachineGrantStore;
  audit: AuditStore;
  now: Date;
  /** The build that applies the lists (`AUD-06` 6c); read only when a list is committed. */
  buildStamp: () => string;
  correlationId: string;
}

function targetOf(grant: MachineGrantDefinition): string {
  return grant.connector === undefined ? `app:${grant.app}` : `connector:${grant.connector}`;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((scope) => left.has(scope));
}

/** The principals one list names; a connector the composition does not approve refuses the run. */
async function principalsFor(store: MachineGrantStore, grant: MachineGrantDefinition): Promise<MachineGrantPrincipal[]> {
  if (grant.connector === undefined) return store.principalsBoundTo(grant.app);
  if (!connectorDefinitions().some((connector) => connector.name === grant.connector)) {
    throw new Error(`the machine grant for connector ${grant.connector} names no approved connector; the reconcile writes nothing`);
  }
  const principal = await store.principalOfConnector(grant.connector);
  return principal === undefined ? [] : [principal];
}

/** Apply every committed list, then report the coverage of every approved connector's live grant. */
export async function reconcileMachineGrants(deps: ReconcileMachineGrantsDeps): Promise<MachineGrantReport> {
  const grants = kernelIdentity().machineGrants;
  const buildStamp = grants.length === 0 ? "" : deps.buildStamp();
  const changes: MachineGrantChange[] = [];
  for (const grant of grants) {
    const target = targetOf(grant);
    const principals = await principalsFor(deps.store, grant);
    if (principals.length === 0) {
      changes.push({ target, outcome: "absent", added: [], removed: [] });
      continue;
    }
    for (const principal of principals) {
      const added = grant.scopes.filter((scope) => !principal.scopes.includes(scope));
      const removed = principal.scopes.filter((scope) => !grant.scopes.includes(scope));
      if (principal.revoked) {
        changes.push({ target, principalId: principal.id, outcome: "revoked", added: [], removed: [] });
        continue;
      }
      if (sameSet(principal.scopes, grant.scopes)) {
        changes.push({ target, principalId: principal.id, outcome: "unchanged", added: [], removed: [] });
        continue;
      }
      if (!(await deps.store.setScopes(principal.id, grant.scopes))) {
        // The row was locked by the read, so only a revoke inside this transaction lands here.
        throw new Error(`the machine grant for ${target} could not be written to ${principal.id}`);
      }
      const envelope = machineGrantEnvelope({
        id: prefixedId("aud", deps.now.getTime()),
        ts: deps.now.toISOString(),
        app: "kernel",
        build_stamp: buildStamp,
        requestId: newRequestId(),
        correlationId: deps.correlationId,
        principalId: principal.id,
        target,
        before: principal.scopes,
        after: grant.scopes,
      });
      // In the reconcile's transaction: the list and its audit row commit together (`AUD-10`).
      await appendAuditEntry(deps.audit, envelope);
      changes.push({ target, principalId: principal.id, outcome: "applied", added, removed, auditEnvelopeId: envelope.id });
    }
  }

  // The coverage of each approved connector's grant as it now stands.
  const clients = [];
  for (const connector of connectorDefinitions()) {
    const principal = await deps.store.principalOfConnector(connector.name);
    if (principal === undefined || principal.revoked) continue;
    clients.push({ clientId: principal.id, name: connector.name, resource: connector.resource, grant: principal.scopes });
  }
  return { changes, gaps: grantCoverage({ clients, apps: kernelIdentity().apps }) };
}
