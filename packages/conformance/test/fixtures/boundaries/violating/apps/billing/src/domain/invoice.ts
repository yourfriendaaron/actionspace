// Violates no-cross-app-dependency: one app reading another app's source.
import { firm } from "../../../crm/src/domain/firm.js";
export const invoice = firm;
