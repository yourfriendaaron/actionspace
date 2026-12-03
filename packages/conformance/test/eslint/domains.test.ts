/**
 * The in-process domain boundary, one file at a time (`contracts/architecture.md`
 * ARCH-02, `contracts/capability.md` CAP-02, `contracts/connectors.md` CONN-02).
 * The valid cases matter most (WF-18): within a domain, to another domain's
 * capability, to app surfaces, to a shared package. Filenames are local because
 * `./tester.js`'s paths sit in no domain.
 */

import rule from "../../src/eslint/rules/no-cross-domain-import.js";
import { tester } from "./tester.js";

const salesCapability = "/repo/apps/crm/src/capabilities/sales/order.ts";
const salesDomain = "/repo/apps/crm/src/domain/sales/customer.ts";
const salesConnector = "/repo/apps/crm/src/connectors/sales/vendor.ts";
const flatCapability = "/repo/apps/crm/src/capabilities/firm.ts";
const surface = "/repo/apps/crm/src/surfaces/rest.ts";

tester.run("no-cross-domain-import", rule, {
  valid: [
    // Inside one domain, in every direction the layering permits.
    { code: 'import { customer } from "../../domain/sales/customer.js";', filename: salesCapability },
    { code: 'import { orders } from "../../db/sales/schema.js";', filename: salesDomain },
    { code: 'import { token } from "../../connectors/sales/tokens.js";', filename: salesCapability },
    // The permitted cross-domain arrow: the other domain's capability, nothing under it.
    {
      code: 'import { approveInvoice } from "../billing/invoice.js";',
      filename: salesCapability,
    },
    // Aliased at the capability layer, same reason.
    {
      code: 'import { approveInvoice } from "@/apps/crm/src/capabilities/billing/invoice.js";',
      filename: salesCapability,
    },
    // App-level destinations, which carry no domain at all.
    { code: 'import { post } from "../../surfaces/rest.js";', filename: salesCapability },
    { code: 'import { Money } from "@yourfriendaaron/types-core";', filename: salesCapability },
    // A file in no domain has no domain to leave (a stated gap).
    {
      code: 'import { invoice } from "../domain/billing/invoice.js";',
      filename: flatCapability,
    },
    { code: 'import { invoice } from "../domain/billing/invoice.js";', filename: surface },
    // A different app is `no-cross-app-import`'s finding; the domain differs so
    // the case proves the rule compares apps.
    {
      code: 'import { ledger } from "../../../../billing/src/domain/ledgers/ledger.js";',
      filename: salesCapability,
    },
    // Same domain, not a prefix collision.
    { code: 'import { x } from "../../db/sales/schema.js";', filename: salesConnector },
  ],
  invalid: [
    {
      code: 'import { invoice } from "../../domain/billing/invoice.js";',
      filename: salesCapability,
      errors: [
        {
          messageId: "crossDomainImport",
          data: { source: "../../domain/billing/invoice.js", other: "billing" },
        },
      ],
    },
    {
      code: 'import { invoices } from "../../db/billing/schema.js";',
      filename: salesCapability,
      errors: [{ messageId: "crossDomainImport" }],
    },
    {
      code: 'import { gateway } from "../../connectors/billing/gateway.js";',
      filename: salesDomain,
      errors: [{ messageId: "crossDomainImport" }],
    },
    {
      // A path alias, readable from the specifier.
      code: 'import { invoice } from "@/apps/crm/src/domain/billing/invoice.js";',
      filename: salesCapability,
      errors: [{ messageId: "crossDomainImport" }],
    },
    {
      // Laundered through a barrel re-export.
      code: 'export { invoice } from "../../domain/billing/invoice.js";',
      filename: salesCapability,
      errors: [{ messageId: "crossDomainImport" }],
    },
    {
      code: 'const { invoice } = require("../../domain/billing/invoice.js");',
      filename: salesConnector,
      errors: [{ messageId: "crossDomainImport" }],
    },
    {
      // A barrel import of the domain directory itself.
      code: 'import { invoice } from "../../domain/billing";',
      filename: salesCapability,
      errors: [{ messageId: "crossDomainImport" }],
    },
    {
      // `sales2` is a different domain, not a longer spelling of this one.
      code: 'import { x } from "../../db/sales2/schema.js";',
      filename: salesCapability,
      errors: [
        {
          messageId: "crossDomainImport",
          data: { source: "../../db/sales2/schema.js", other: "sales2" },
        },
      ],
    },
  ],
});
