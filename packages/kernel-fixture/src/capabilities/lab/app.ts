/**
 * The `lab` app as the kernel knows it: its scopes, its one role and the
 * capability list a mandate's grantor authority is read from (`IDN-15a`).
 * Every capability a mandate entry or mitigation names carries its required
 * scope here, so the kernel can check the grantor's own grant reaches it.
 */
import type { KernelAppDefinition } from "@yourfriendaaron/kernel/identity/app-definition";
import { LAB_NAMES as N } from "./names.js";

/** An agent's outward act outside a mandate's bounds, or on request, waits for the investigator it acts for (`CAP-30c`). */
const STAGED = { confirmer_role: N.role_investigator, four_eyes: false, on_confirm: N.settle_staged_act } as const;

export const LAB_APP: KernelAppDefinition = {
  name: N.app,
  label: N.label,
  scopes: [N.scope_read, N.scope_compute, N.scope_deposit, N.scope_delegate, N.scope_reconcile, N.scope_settle],
  ordinaryCeiling: [N.scope_read, N.scope_compute, N.scope_deposit, N.scope_delegate],
  roles: [
    {
      name: N.role_investigator,
      label: "investigator",
      scopes: [N.scope_read, N.scope_compute, N.scope_deposit, N.scope_delegate],
    },
  ],
  capabilities: [
    { name: N.run_reproduction, title: "Run a paper's code", action: `${N.app}.${N.run_reproduction}`, requiredScope: N.scope_compute, sideEffects: ["write"], agentTool: true },
    {
      name: N.reserve_gpu_allocation,
      title: "Reserve a GPU allocation",
      action: `${N.app}.${N.reserve_gpu_allocation}`,
      requiredScope: N.scope_compute,
      sideEffects: ["write"],
      agentTool: true,
      confirmation: STAGED,
    },
    { name: N.release_gpu_allocation, title: "Release a GPU allocation", action: `${N.app}.${N.release_gpu_allocation}`, requiredScope: N.scope_compute, sideEffects: ["write"], agentTool: true },
    {
      name: N.file_deposit_request,
      title: "File a deposit request",
      action: `${N.app}.${N.file_deposit_request}`,
      requiredScope: N.scope_deposit,
      sideEffects: ["write", "external"],
      agentTool: true,
      confirmation: STAGED,
    },
    {
      name: N.settle_staged_act,
      title: "Settle a staged act",
      action: `${N.app}.${N.settle_staged_act}`,
      requiredScope: N.scope_settle,
      sideEffects: ["write", "external"],
      rest: { method: "POST", path: "/v1/staged-acts/settle" },
    },
    { name: N.prune_run_notes, title: "Prune run notes", action: `${N.app}.${N.prune_run_notes}`, requiredScope: N.scope_compute, sideEffects: ["write"], agentTool: true },
    { name: N.start_worker_task, title: "Start a worker task", action: `${N.app}.${N.start_worker_task}`, requiredScope: N.scope_delegate, sideEffects: ["write"], agentTool: true },
    { name: N.drain_mitigations, title: "Run the mitigation drain", action: `${N.app}.${N.drain_mitigations}`, requiredScope: N.scope_reconcile, sideEffects: ["write"] },
  ],
};

/** The lab service principal's committed grant (`IDN-11`): its tick's drains. */
export const LAB_SERVICE_SCOPES: readonly string[] = [N.scope_reconcile];
