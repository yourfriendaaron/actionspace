// Permitted intra-service arrows under a non-default app root: clean only if
// `no-cross-app-dependency` derives its back-reference from the configured app path.
import { createFirm } from "../operations/firm.js";
export const post = createFirm;
