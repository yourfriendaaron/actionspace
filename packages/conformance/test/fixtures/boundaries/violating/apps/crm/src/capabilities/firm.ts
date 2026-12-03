// Violates no-capability-to-persistence and no-upward-from-capabilities.
import { firms } from "../db/schema.js";
import { list } from "../surfaces/rest.js";
export const createFirm = () => [firms, list];
