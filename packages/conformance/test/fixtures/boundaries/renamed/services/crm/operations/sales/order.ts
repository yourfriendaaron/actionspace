// Own-domain core is permitted; billing's core is not, proving the domain rule's
// derived back-reference resolves under a rename.
import { customer } from "../../core/sales/customer.js";
import { invoice } from "../../core/billing/invoice.js";
export const placeOrder = () => [customer, invoice];
