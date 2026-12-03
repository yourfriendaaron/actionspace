// Cross-service import: must still fire under the renamed root (a back-reference
// one character too wide would exclude it).
import { create } from "../../crm/core/firm.js";
export const invoice = create;
