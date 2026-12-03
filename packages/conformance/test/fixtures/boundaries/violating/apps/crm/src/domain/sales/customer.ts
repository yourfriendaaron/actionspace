// Violates no-domain-to-connector (own domain's connector, so not cross-domain)
// and no-cross-domain-dependency (billing's schema) on the second import.
import { fetchAccount } from "../../connectors/sales/vendor.js";
import { invoices } from "../../db/billing/schema.js";
export const customer = () => [fetchAccount, invoices];
