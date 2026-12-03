// Violates no-interface-below-capabilities (first import) and no-surface-to-connector (second).
import { firms } from "../src/db/schema.js";
import { fetchAccount } from "../src/connectors/sales/vendor.js";
export const screen = () => [firms, fetchAccount];
