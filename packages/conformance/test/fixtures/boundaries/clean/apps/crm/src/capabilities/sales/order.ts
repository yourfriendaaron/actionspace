// Permitted: own domain layer, own connector, and another domain's capability
// (the one path between domains).
import { customer } from "../../domain/sales/customer.js";
import { approveInvoice } from "../billing/invoice.js";
import { fetchAccount } from "../../connectors/sales/vendor.js";
export const placeOrder = () => [customer, approveInvoice, fetchAccount];
