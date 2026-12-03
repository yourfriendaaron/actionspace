// Violates no-cross-domain-dependency twice: billing's domain layer and connector
// (only billing's capability is permitted).
import { invoice } from "../../domain/billing/invoice.js";
import { charge } from "../../connectors/billing/gateway.js";
export const placeOrder = () => [invoice, charge];
