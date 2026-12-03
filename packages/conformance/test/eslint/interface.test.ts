/** The interface rules: `DSN-01` and `DSN-07`. */

import noIdentifier from "../../src/eslint/rules/no-identifier-in-ui-text.js";
import noArbitrary from "../../src/eslint/rules/no-arbitrary-style-value.js";
import noPrimitive from "../../src/eslint/rules/no-carbon-primitive-token.js";
import { jsxTester, uiFile } from "./tester.js";

jsxTester.run("no-identifier-in-ui-text", noIdentifier, {
  valid: [
    { code: "const row = <td>{firm.name}</td>;", filename: uiFile },
    // A key is not rendered, and neither is a value attribute.
    { code: "const row = <option key={firm.id} value={firm.id}>{firm.name}</option>;", filename: uiFile },
    {
      // The audit console is the one place the identifier is the information.
      code: "const row = <td>{event.id}</td>;",
      filename: "/repo/apps/kernel/ui/audit/row.tsx",
      options: [{ allow: ["**/ui/audit/**"], attributes: ["title"] }],
    },
  ],
  invalid: [
    {
      code: "const row = <td>{firm.id}</td>;",
      filename: uiFile,
      errors: [{ messageId: "identifierAsText", data: { name: "id" } }],
    },
    {
      code: "const row = <td>{`Firm ${firmId}`}</td>;",
      filename: uiFile,
      errors: [{ messageId: "identifierAsText", data: { name: "firmId" } }],
    },
    {
      code: "const cell = <span aria-label={firm.firm_id}>x</span>;",
      filename: uiFile,
      errors: [
        { messageId: "identifierInAttribute", data: { name: "firm_id", attribute: "aria-label" } },
      ],
    },
  ],
});

jsxTester.run("no-arbitrary-style-value", noArbitrary, {
  valid: [
    { code: 'const cell = <td className="mt-4 text-secondary">x</td>;', filename: uiFile },
    { code: 'const cell = <td style={{ marginTop: 0 }}>x</td>;', filename: uiFile },
    // An all-hex word is not a colour; false positives teach adopters to disable the rule.
    { code: 'const link = <a href="#feed">Feed</a>;', filename: uiFile },
    { code: 'const link = <a href="#deadbeefcafe">Anchor</a>;', filename: uiFile },
    // Hex values belong only in the design system package's gap tokens.
    {
      code: 'export const brand = "#0f62fe";',
      filename: "/repo/packages/design-system/tokens.ts",
      options: [{ ui: ["**/design-system/**"], tokens: ["**/design-system/**"] }],
    },
    // Using Carbon's utility classes is sanctioned (`DSN-12`); only overriding the namespace is banned.
    {
      code: 'const heading = <h1 className="cds--type-heading-compact-01 cds--flex">Heading</h1>;',
      filename: uiFile,
    },
    { code: "const cls = `cds--type-body-compact-01`;", filename: uiFile },
    // A screen's ordinary imports are not styling systems.
    { code: 'import { Button } from "@carbon/react";', filename: uiFile },
    // The design system package imports `@carbon/styles` (`DSN-03`), exempt via the `tokens` option.
    {
      code: 'import "@carbon/styles";',
      filename: "/repo/packages/design-system/src/theme.ts",
      options: [{ ui: ["**/design-system/**"], tokens: ["**/design-system/**"] }],
    },
  ],
  invalid: [
    {
      code: 'const cell = <td style={{ color: "#0f62fe" }}>x</td>;',
      filename: uiFile,
      errors: [{ messageId: "hexColour", data: { value: "#0f62fe" } }],
    },
    {
      // The three unambiguous CSS hex lengths still report anywhere.
      code: 'const cell = <td className="#abc">x</td>;',
      filename: uiFile,
      errors: [{ messageId: "hexColour", data: { value: "#abc" } }],
    },
    {
      code: 'const cell = <td className="#0f62feff">x</td>;',
      filename: uiFile,
      errors: [{ messageId: "hexColour", data: { value: "#0f62feff" } }],
    },
    {
      // Four digits IS a colour in a colour context (RGBA shorthand).
      code: 'const cell = <td style={{ backgroundColor: "#feed" }}>x</td>;',
      filename: uiFile,
      errors: [{ messageId: "hexColour", data: { value: "#feed" } }],
    },
    {
      code: 'const cell = <td className="mt-[13px]">x</td>;',
      filename: uiFile,
      errors: [{ messageId: "arbitraryUtility" }],
    },
    {
      code: 'const cell = <td style={{ fontSize: "13px" }}>x</td>;',
      filename: uiFile,
      errors: [{ messageId: "rawLength", data: { value: "13px" } }],
    },
    {
      code: "const cell = <td style={{ marginTop: 13 }}>x</td>;",
      filename: uiFile,
      errors: [{ messageId: "rawLength", data: { value: "13" } }],
    },
    // A second styling system, in every import shape (`DSN-01`, `DSN-03`, `DSN-14`).
    {
      code: 'import "tailwindcss";',
      filename: uiFile,
      errors: [{ messageId: "secondStylingSystem", data: { source: "tailwindcss" } }],
    },
    {
      code: 'import styled from "styled-components";',
      filename: uiFile,
      errors: [{ messageId: "secondStylingSystem", data: { source: "styled-components" } }],
    },
    {
      code: 'import { css } from "@emotion/css";',
      filename: uiFile,
      errors: [{ messageId: "secondStylingSystem", data: { source: "@emotion/css" } }],
    },
    {
      code: 'const tw = require("tailwindcss");',
      filename: uiFile,
      errors: [{ messageId: "secondStylingSystem", data: { source: "tailwindcss" } }],
    },
    // The layer beneath the package, named directly by an app (`DSN-03`).
    {
      code: 'import "@carbon/styles/scss/theme";',
      filename: uiFile,
      errors: [{ messageId: "secondStylingSystem", data: { source: "@carbon/styles/scss/theme" } }],
    },
    // Overriding Carbon's class namespace (`DSN-14`), in class or `[class*=…]` form.
    {
      code: 'const sheet = ".cds--btn { color: red; }";',
      filename: uiFile,
      errors: [{ messageId: "cdsClassOverride" }],
    },
    {
      code: 'const sheet = `[class*="cds--"] { color: red }`;',
      filename: uiFile,
      errors: [{ messageId: "cdsClassOverride" }],
    },
  ],
});

/**
 * `no-carbon-primitive-token`. The valid semantic tokens, including those with a
 * colour word in their name, guard against a rule that reports every `--cds-` token.
 */
jsxTester.run("no-carbon-primitive-token", noPrimitive, {
  valid: [
    // The semantic layer, which is the whole of what a screen is allowed.
    { code: 'const s = "var(--cds-layer-01)";', filename: uiFile },
    { code: 'const s = "var(--cds-text-secondary)";', filename: uiFile },
    { code: 'const s = "var(--cds-border-subtle-01)";', filename: uiFile },
    // Real semantic tokens whose names contain a family word.
    { code: 'const s = "var(--cds-support-error)";', filename: uiFile },
    { code: 'const s = "var(--cds-tag-background-red)";', filename: uiFile },
    { code: 'const s = "var(--cds-tag-color-cool-gray)";', filename: uiFile },
    { code: 'const s = "var(--cds-chat-bubble-user)";', filename: uiFile },
    // Not a token at all.
    { code: 'const s = "gray-20";', filename: uiFile },
    { code: 'const s = "--other-gray-20";', filename: uiFile },
    // Outside the interface, where a primitive may legitimately be written down.
    { code: 'const s = "var(--cds-gray-20)";', filename: "/repo/apps/crm/src/domain/firm.ts" },
    { code: 'import { gray20 } from "@carbon/colors";', filename: "/repo/apps/crm/src/domain/firm.ts" },
    // The component library is not the palette; importing it is the point.
    { code: 'import { Button } from "@carbon/react";', filename: uiFile },
    // Explicitly allowed, for a tree that genuinely defines a theme.
    {
      code: 'const s = "var(--cds-gray-20)";',
      filename: "/repo/packages/design-system/ui/theme.ts",
      options: [{ ui: ["**/ui/**"], allow: ["**/design-system/**"] }],
    },
  ],
  invalid: [
    {
      code: 'const cell = <td style={{ background: "var(--cds-gray-20)" }}>x</td>;',
      filename: uiFile,
      errors: [{ messageId: "primitiveToken", data: { value: "--cds-gray-20" } }],
    },
    {
      // The bare property name, not only inside a `var()`.
      code: 'const s = "--cds-blue-60";',
      filename: uiFile,
      errors: [{ messageId: "primitiveToken", data: { value: "--cds-blue-60" } }],
    },
    {
      // Two-word families report under their own names (longest-first matching).
      code: 'const s = "var(--cds-cool-gray-100)";',
      filename: uiFile,
      errors: [{ messageId: "primitiveToken", data: { value: "--cds-cool-gray-100" } }],
    },
    {
      code: 'const s = "var(--cds-warm-gray-10)";',
      filename: uiFile,
      errors: [{ messageId: "primitiveToken", data: { value: "--cds-warm-gray-10" } }],
    },
    {
      // A family with no step: `--cds-white` and `--cds-black` are primitives too.
      code: 'const s = "var(--cds-white)";',
      filename: uiFile,
      errors: [{ messageId: "primitiveToken", data: { value: "--cds-white" } }],
    },
    {
      // In a template, which is where a token name is most likely assembled.
      code: "const s = `background: var(--cds-magenta-50)`;",
      filename: uiFile,
      errors: [{ messageId: "primitiveToken", data: { value: "--cds-magenta-50" } }],
    },
    {
      // The JavaScript names, which reach a primitive without typing `--cds-`.
      code: 'import { gray20 } from "@carbon/colors";',
      filename: uiFile,
      errors: [{ messageId: "primitiveImport", data: { source: "@carbon/colors" } }],
    },
  ],
});
