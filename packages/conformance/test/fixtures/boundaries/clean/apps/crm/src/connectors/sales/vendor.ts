// Own domain's token table, which CONN-03 puts in that domain's schema.
import { orders } from "../../db/sales/schema.js";
export const fetchAccount = () => orders;
