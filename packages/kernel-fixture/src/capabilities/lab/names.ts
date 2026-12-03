/**
 * Every name the fixture's `lab` app puts on the wire, in the registry or in
 * the kernel: its app, scopes, role, relation, resource types and
 * capabilities. The director approved them for journey J2 (as-8wp); the
 * platform's own names it serves beside them (`start_worker_task`,
 * `drain_mitigations`) are the core's.
 */
export const LAB_NAMES = {
  /** The app: its `kernel.app.name`, scope prefix, audit `app` and tool prefix (`MCP-02`). */
  app: "lab",
  label: "Lab",
  /** Its scopes, `<app>:<action>`. */
  scope_read: "lab:read",
  scope_compute: "lab:compute",
  scope_deposit: "lab:deposit",
  /** The kernel's delivery of a staged act's confirmation (`CAP-30c`). */
  scope_settle: "lab:settle",
  /** `start_worker_task`'s scope (`IDN-14e`). */
  scope_delegate: "lab:agent_tasks.delegate",
  /** The app's own drains on its tick: the mitigation and reconciliation drains' scope. */
  scope_reconcile: "lab:effects.reconcile",
  /** Its one role, `<app>.<tier>`: the investigator who grants the fleet its mandate. */
  role_investigator: "lab.investigator",
  /** The relation a paper's rows hold (`AUTHZ-10`). */
  relation_investigator: "investigator",
  /** Resource types, `<app>.<resource>`. */
  resource_paper: "lab.paper",
  resource_allocation: "lab.gpu_allocation",
  resource_run_note: "lab.run_note",
  resource_deposit_request: "lab.deposit_request",
  resource_repository: "lab.repository",
  resource_agent_task: "lab.agent_task",
  resource_drain: "lab.mitigation_drain",
  resource_staged_act: "lab.staged_act",
  /** Capabilities. */
  run_reproduction: "run_reproduction",
  reserve_gpu_allocation: "reserve_gpu_allocation",
  release_gpu_allocation: "release_gpu_allocation",
  file_deposit_request: "file_deposit_request",
  prune_run_notes: "prune_run_notes",
  start_worker_task: "start_worker_task",
  drain_mitigations: "drain_mitigations",
  /** The `on_confirm` capability the kernel delivers a staged act's outcome to. */
  settle_staged_act: "settle_staged_act",
  /** The deposit repository's effect provider (`CONN-19`). */
  deposit_provider: "deposit_repository",
  /** The service principal the app's tick and inbox posts run under (`kernel.service_app_binding`). */
  service_sub: "svc_lab",
} as const;

/** `<app>.<capability>`: how an envelope, a mandate and an agent definition name a capability. */
export function labQualified(capability: string): string {
  return `${LAB_NAMES.app}.${capability}`;
}
