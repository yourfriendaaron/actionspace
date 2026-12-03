// Violates no-package-to-app: a shared package reaching into an app.
import { firm } from "../../apps/crm/src/domain/firm.js";
export const shared = firm;
