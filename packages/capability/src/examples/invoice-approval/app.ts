/**
 * The example's registry: the invoice's approval and summary, the invoice's
 * stored files, its erasure and the files prune, over the ports its
 * composition root binds. `@yourfriendaaron/runtime-pg` gives the files table
 * (`createPgStoredFiles`) and `@yourfriendaaron/capability` the S3-compatible
 * store (`createS3ObjectStore`); this module names neither, so the registry
 * builds under any binding, the in-memory doubles of the unit tests included.
 */
import { Registry } from "../../index.js";
import type { FileKind, RegisteredCapability } from "../../index.js";
import { defineApprovalCapabilities } from "./capability.js";
import type { ApprovalCapabilities } from "./capability.js";
import { defineInvoiceErasure } from "./erasure.js";
import { INVOICE_FILE, defineInvoiceFileCapabilities } from "./files.js";
import type { InvoiceFileCapabilities, InvoiceFilePorts } from "./files.js";
import { definePruneInvoiceFiles } from "./jobs/prune-invoice-files.js";
import { pgInvoiceRecords } from "./persistence.js";
import type { InvoiceRecords } from "./persistence.js";

export interface InvoiceApprovalPorts extends InvoiceFilePorts {
  /** The invoice's file kind. Default `INVOICE_FILE`; a test declares another to run the no-scan stance. */
  kind?: FileKind;
  /** The invoice's own table, as its erasure reaches it. Default `pgInvoiceRecords`. */
  invoices?: InvoiceRecords;
}

export interface InvoiceApproval {
  registry: Registry;
  capabilities: ApprovalCapabilities &
    InvoiceFileCapabilities & { eraseInvoice: RegisteredCapability; pruneFiles: RegisteredCapability };
}

export function createInvoiceApproval(ports: InvoiceApprovalPorts): InvoiceApproval {
  const registry = new Registry();
  const kind = ports.kind ?? INVOICE_FILE;
  const approval = defineApprovalCapabilities(registry);
  const files = defineInvoiceFileCapabilities(registry, ports, kind);
  const eraseInvoice = defineInvoiceErasure(registry, { ...ports, invoices: ports.invoices ?? pgInvoiceRecords });
  const pruneFiles = definePruneInvoiceFiles(registry, ports, kind);
  registry.assertReferencesResolve();
  return { registry, capabilities: { ...approval, ...files, eraseInvoice, pruneFiles } };
}
