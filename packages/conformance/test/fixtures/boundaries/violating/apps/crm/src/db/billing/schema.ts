// Violates no-domain-to-connector from the persistence half of that rule.
import { charge } from "../../connectors/billing/gateway.js";
export const invoices = charge;
