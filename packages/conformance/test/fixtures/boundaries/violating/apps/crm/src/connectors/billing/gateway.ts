// Violates no-upward-from-connectors twice (capability and surface).
import { createFirm } from "../../capabilities/firm.js";
import { list } from "../../surfaces/rest.js";
export const charge = () => [createFirm, list];
