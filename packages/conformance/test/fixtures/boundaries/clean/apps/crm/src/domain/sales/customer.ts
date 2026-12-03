// Down into its own domain's schema.
import { orders } from "../../db/sales/schema.js";
export const customer = () => orders;
