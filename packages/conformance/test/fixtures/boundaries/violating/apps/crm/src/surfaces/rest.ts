// Violates no-surface-below-capabilities (first import) and no-surface-to-connector (second).
import { firms } from "../db/schema.js";
import { fetchAccount } from "../connectors/sales/vendor.js";
export const list = () => [firms, fetchAccount];
