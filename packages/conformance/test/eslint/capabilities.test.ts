/** The descriptor rules: `CAP-05` to `CAP-09`, `CAP-16` to `CAP-19`, `API-10`, `API-11`, `AUTHZ-03`. */

import descriptorComplete from "../../src/eslint/rules/capability-descriptor-complete.js";
import noBareArray from "../../src/eslint/rules/no-bare-array-response.js";
import pagePagination from "../../src/eslint/rules/page-pagination.js";
import visibilityDeclared from "../../src/eslint/rules/visibility-declared.js";
import noRoleGate, { nestedRoleGate } from "../../src/eslint/rules/no-role-gate.js";
import noInvoker from "../../src/eslint/rules/no-invoker-in-capability.js";
import { capabilityFile, surfaceFile, tester } from "./tester.js";
import { cite } from "../../src/cite.js";

/**
 * A complete descriptor: closed `z.strictObject` input and stripping `z.object`
 * output (`CAP-06`), domain-qualified `resource_type` (`CAP-27`) agreeing with
 * `audit_action` (`CAP-09`).
 */
const complete = (extra = "") => `
  export const createFirm = define({
    name: "create_firm",
    title: "Create a firm",
    summary: "Create a new firm record.",
    required_scope: SCOPES.CRM_FIRM_CREATE,
    side_effects: ["write"],
    audit_action: "crm.create_firm",
    data_class: "internal",
    resource_type: "crm.firm",
    surfaces: ["rest", "mcp", "ui", "cli"],
    failure_states: [],
    input: z.strictObject({ name: z.string() }),
    output: z.object({ firm: FirmSchema }),
    ${extra}
    handler: async (input, ctx) => ({ firm: await firms.create(input, ctx.acting_for.sub) }),
  });
`;

tester.run("capability-descriptor-complete", descriptorComplete, {
  valid: [
    { code: complete(), filename: capabilityFile },
    // A computed key with static text is the field it spells.
    { code: complete().replace('data_class: "internal"', '["data_class"]: "internal"'), filename: capabilityFile },
    {
      code: complete('side_effects: ["write", "external"], rate_limit: { per_principal: "30/minute" },'),
      filename: capabilityFile,
    },
    {
      code: complete('rate_limit: { none: true, reason: "fan-out is bounded by the queue depth" },'),
      filename: capabilityFile,
    },
    // The fields define() defaults are not required at the call site.
    {
      code: complete()
        .replace('audit_action: "crm.create_firm",\n', "")
        .replace('surfaces: ["rest", "mcp", "ui", "cli"],\n', "")
        .replace("failure_states: [],\n", ""),
      filename: capabilityFile,
    },
    // An unbounded restricted destructive capability that leaves mcp to the default.
    {
      code: complete('reversal: { none: true, reason: "a hard delete" },')
        .replace('surfaces: ["rest", "mcp", "ui", "cli"],\n', "")
        .replace('side_effects: ["write"]', 'side_effects: ["destructive"]')
        .replace('data_class: "internal"', 'data_class: "restricted"'),
      filename: capabilityFile,
    },
    // A spread can supply anything, so absence stops being evidence.
    { code: 'const c = define({ ...base, name: "create_firm" });', filename: capabilityFile },
    // The bound a spread may carry (`max_batch`, a reversing capability) stops being absent.
    {
      code: complete('...bounds,')
        .replace('surfaces: ["rest", "mcp", "ui", "cli"]', 'surfaces: ["rest", "mcp"]')
        .replace('side_effects: ["write"]', 'side_effects: ["destructive"]')
        .replace('data_class: "internal"', 'data_class: "restricted"'),
      filename: capabilityFile,
    },
    // CAP-15: the facts and the named surfaces agree, so no reason is asked for.
    {
      code: complete('confirmed_by: "none",'),
      filename: capabilityFile,
    },
    {
      code: complete('confirmed_by: "app",').replace(
        'surfaces: ["rest", "mcp", "ui", "cli"]',
        'surfaces: ["rest", "ui"]',
      ),
      filename: capabilityFile,
    },
    {
      code: complete('confirmed_by: "host",').replace(
        'surfaces: ["rest", "mcp", "ui", "cli"]',
        'surfaces: ["mcp"]',
      ),
      filename: capabilityFile,
    },
    {
      code: complete()
        .replace('side_effects: ["write"]', 'side_effects: ["write", "inference"]')
        .replace('surfaces: ["rest", "mcp", "ui", "cli"]', 'surfaces: ["rest", "ui", "cli"]'),
      filename: capabilityFile,
    },
    // Left to the derivation, a withholding fact needs nothing written beside it.
    {
      code: complete('confirmed_by: "app",')
        .replace('side_effects: ["write"]', 'side_effects: ["write", "learning"]')
        .replace('surfaces: ["rest", "mcp", "ui", "cli"],\n', ""),
      filename: capabilityFile,
    },
    // The override: ui or rest under host, its reason on the descriptor so it reaches the snapshot.
    {
      code: complete('confirmed_by: "host", surfaces_reason: REASONS.CONSOLE_PREVIEW,'),
      filename: capabilityFile,
    },
    // A spread can carry the reason.
    {
      code: complete('confirmed_by: "host", ...overrides,'),
      filename: capabilityFile,
    },
  ],
  invalid: [
    {
      // CAP-15, MCP-15: inference keeps a capability off the host surface.
      code: complete().replace('side_effects: ["write"]', 'side_effects: ["write", "inference"]'),
      filename: capabilityFile,
      errors: [{ messageId: "mcpAgainstFact", data: { fact: "side_effects 'inference'" } }],
    },
    {
      code: complete().replace('side_effects: ["write"]', 'side_effects: ["write", "learning"]'),
      filename: capabilityFile,
      errors: [{ messageId: "mcpAgainstFact", data: { fact: "side_effects 'learning'" } }],
    },
    {
      // The click is on an app surface, so the host surface cannot complete the action.
      code: complete('confirmed_by: "app",'),
      filename: capabilityFile,
      errors: [{ messageId: "mcpAgainstFact", data: { fact: "confirmed_by 'app'" } }],
    },
    {
      // No reason excuses mcp, written beside it or carried by a spread.
      code: complete('confirmed_by: "app", surfaces_reason: "the host supplies the text", ...overrides,'),
      filename: capabilityFile,
      errors: [{ messageId: "mcpAgainstFact", data: { fact: "confirmed_by 'app'" } }],
    },
    {
      // No app surface has a host to approve: ui and rest are each reported.
      code: complete('confirmed_by: "host",'),
      filename: capabilityFile,
      errors: [
        { messageId: "surfaceAgainstFact", data: { surface: "ui" } },
        { messageId: "surfaceAgainstFact", data: { surface: "rest" } },
      ],
    },
    {
      // A blank reason is no reason.
      code: complete('confirmed_by: "host", surfaces_reason: "  ",'),
      filename: capabilityFile,
      errors: [{ messageId: "surfaceAgainstFact" }, { messageId: "surfaceAgainstFact" }],
    },
    {
      code: complete('confirmed_by: "user",'),
      filename: capabilityFile,
      errors: [{ messageId: "confirmationOffSet", data: { value: "user" } }],
    },
    {
      // MCP-15: nothing on the host surface requires the app's inference or a learning write.
      code: complete('confirmed_by: "host",')
        .replace('side_effects: ["write"]', 'side_effects: ["write", "learning"]')
        .replace('surfaces: ["rest", "mcp", "ui", "cli"],\n', ""),
      filename: capabilityFile,
      errors: [{ messageId: "hostConfirmedModelWork", data: { effect: "learning" } }],
    },
    {
      code: 'const c = define({ name: "create_firm" });',
      filename: capabilityFile,
      errors: [
        { messageId: "missingField", data: { field: "title", rule: cite("CAP-05") } },
        { messageId: "missingField", data: { field: "summary", rule: cite("CAP-05") } },
        { messageId: "missingField", data: { field: "required_scope", rule: cite("AUTHZ-05") } },
        { messageId: "missingField", data: { field: "side_effects", rule: cite("CAP-08") } },
        { messageId: "missingField", data: { field: "data_class", rule: cite("CAP-16") } },
        { messageId: "missingField", data: { field: "resource_type", rule: cite("CAP-27") } },
        { messageId: "missingField", data: { field: "input", rule: cite("CAP-06") } },
        { messageId: "missingField", data: { field: "output", rule: cite("CAP-06") } },
        { messageId: "missingField", data: { field: "handler", rule: cite("CAP-05") } },
      ],
    },
    {
      // The runtime refuses a descriptor with no handler (CAP-05).
      code: complete().replace(/^    handler: .*\n/m, ""),
      filename: capabilityFile,
      errors: [{ messageId: "missingField", data: { field: "handler", rule: cite("CAP-05") } }],
    },
    {
      // A computed key names whatever `data_class` holds at run time, never the field.
      code: complete().replace('data_class: "internal"', '[data_class]: "internal"'),
      filename: capabilityFile,
      errors: [{ messageId: "missingField", data: { field: "data_class", rule: cite("CAP-16") } }],
    },
    {
      // The typo that silently drops the capability below the audit threshold.
      code: complete().replace('data_class: "internal"', 'data_class: "confidental"'),
      filename: capabilityFile,
      errors: [{ messageId: "dataClassOffLadder", data: { value: "confidental" } }],
    },
    {
      code: complete().replace('side_effects: ["write"]', 'side_effects: ["write", "destructive"]'),
      filename: capabilityFile,
      errors: [{ messageId: "missingReversal" }],
    },
    {
      code: complete('rate_limit: { none: true },'),
      filename: capabilityFile,
      errors: [{ messageId: "unreasonedOptOut", data: { field: "rate_limit" } }],
    },
    {
      code: complete().replace("output: z.object({ firm: FirmSchema })", "output: z.any()"),
      filename: capabilityFile,
      errors: [{ messageId: "anySchema", data: { field: "output" } }],
    },
    {
      code: complete().replace(
        "required_scope: SCOPES.CRM_FIRM_CREATE",
        "required_scope: [SCOPES.CRM_FIRM_CREATE, SCOPES.CRM_FIRM_READ]",
      ),
      filename: capabilityFile,
      errors: [{ messageId: "scopeNotSingle" }],
    },
    {
      // An open input, which Zod silently strips.
      code: complete().replace("z.strictObject({ name: z.string() })", "z.object({ name: z.string() })"),
      filename: capabilityFile,
      errors: [{ messageId: "openInputObject" }],
    },
    {
      // A nested object left open inside a closed one.
      code: complete().replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.strictObject({ filter: z.object({ country: z.string() }) })",
      ),
      filename: capabilityFile,
      errors: [{ messageId: "openInputObject" }],
    },
    {
      code: complete().replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.looseObject({ name: z.string() })",
      ),
      filename: capabilityFile,
      errors: [{ messageId: "openInputObject" }],
    },
    {
      code: complete().replace('resource_type: "crm.firm"', 'resource_type: "firm"'),
      filename: capabilityFile,
      errors: [{ messageId: "unqualifiedResourceType", data: { value: "firm" } }],
    },
    {
      // CAP-09: `resource_type` selects the database role, `audit_action` files the
      // audit row; only an agreement check catches them disagreeing.
      code: complete().replace('audit_action: "crm.create_firm"', 'audit_action: "billing.create_firm"'),
      filename: capabilityFile,
      errors: [
        {
          messageId: "domainDisagreement",
          data: {
            auditAction: "billing.create_firm",
            resourceType: "crm.firm",
            auditDomain: "billing",
            resourceDomain: "crm",
          },
        },
      ],
    },
    {
      // CAP-15: naming mcp for this shape needs the bound written where the snapshot carries it.
      code: complete('reversal: { none: true, reason: "a hard delete" },')
        .replace('surfaces: ["rest", "mcp", "ui", "cli"]', 'surfaces: ["rest", "mcp"]')
        .replace('side_effects: ["write"]', 'side_effects: ["destructive"]')
        .replace('data_class: "internal"', 'data_class: "restricted"'),
      filename: capabilityFile,
      errors: [{ messageId: "agentExposureUnbounded" }],
    },
  ],
});

tester.run("no-bare-array-response", noBareArray, {
  valid: [
    { code: complete(), filename: capabilityFile },
    {
      code: complete().replace(
        "output: z.object({ firm: FirmSchema })",
        "output: listOutput(FirmSchema)",
      ),
      filename: capabilityFile,
    },
  ],
  invalid: [
    {
      code: complete().replace("output: z.object({ firm: FirmSchema })", "output: z.array(FirmSchema)"),
      filename: capabilityFile,
      errors: [{ messageId: "bareArray" }],
    },
    {
      code: complete().replace("output: z.object({ firm: FirmSchema })", "output: FirmSchema.array()"),
      filename: capabilityFile,
      errors: [{ messageId: "bareArray" }],
    },
    {
      // The array chained with a bound: the root call still names the shape.
      code: complete().replace("output: z.object({ firm: FirmSchema })", "output: z.array(FirmSchema).max(50)"),
      filename: capabilityFile,
      errors: [{ messageId: "bareArray" }],
    },
    {
      code: complete().replace("output: z.object({ firm: FirmSchema })", "output: FirmSchema.array().describe(\"every firm\")"),
      filename: capabilityFile,
      errors: [{ messageId: "bareArray" }],
    },
  ],
});

const IN = "input: z.strictObject({ name: z.string() })";
const OUT = "output: z.object({ firm: FirmSchema })";
const list = (input: string, output = "output: listOutput(FirmSchema)") =>
  complete().replace(IN, input).replace(OUT, output);
const PAGED = "page: z.number().int().min(1).default(1), page_size: z.literal(PAGE_SIZES).default(10)";
const HAND_OUTPUT =
  "output: z.object({ items: z.array(FirmSchema), page: z.number(), page_size: z.number(), total_items: z.number() })";

/** The one descriptor the search builder registers (`CAP-20`): `more`, and no `total_items`. */
const search = (
  input = "input: searchInput({ resource_types, key_kinds })",
  output = "output: searchOutput({ resource_types, match_reasons })",
) =>
  complete()
    .replace("define({", "defineSearchCapability({")
    .replace("required_scope: SCOPES.CRM_FIRM_CREATE,", "search: { resource_types: facts, ranking_legs: legs },")
    .replace(IN, input)
    .replace(OUT, output)
    .replace("\n  });", "\n  }, registry);");
const SEARCH_OUTPUT =
  "output: z.object({ items: z.array(Card), page: z.number(), page_size: z.literal(PAGE_SIZES), more: z.boolean() })";

/** The continuation form (`API-10`): a declared reason, `cursor` in and `next` out. */
const continued = (
  input = "input: continuationInput()",
  output = "output: continuationOutput(EventSchema)",
  declaration = 'continuation: { reason: "append_only" },',
) => complete(declaration).replace(IN, input).replace(OUT, output);
const CONTINUED_INPUT = "input: z.strictObject({ cursor: z.string().optional(), page_size: z.literal(PAGE_SIZES).default(10) })";
const CONTINUED_OUTPUT = "output: z.object({ items: z.array(EventSchema), page_size: z.literal(PAGE_SIZES), next: z.string().nullable() })";

/** Cases use `z.strictObject` (`CAP-06`); open spellings are read too, so a doubly wrong descriptor reports twice. */
tester.run("page-pagination", pagePagination, {
  valid: [
    // The continuation form, by its builders and by hand, for each reason in the closed set.
    { code: continued(), filename: capabilityFile },
    { code: continued(undefined, undefined, 'continuation: { reason: "vendor_cursor" },'), filename: capabilityFile },
    { code: continued('input: continuationInput({ filters: { kind: z.string().optional() } })'), filename: capabilityFile },
    { code: continued(CONTINUED_INPUT, CONTINUED_OUTPUT), filename: capabilityFile },
    // The bounded-set form: items alone, bounded at or below the largest page size, no paging input.
    { code: list("input: z.strictObject({})", "output: z.object({ items: z.array(FreezeSchema).max(50) })"), filename: capabilityFile },
    { code: list("input: z.strictObject({})", 'output: z.object({ items: z.array(FreezeSchema).max(20).describe("every freeze") })'), filename: capabilityFile },
    { code: list("input: z.strictObject({ app: z.string() })", "output: z.strictObject({ items: z.array(FreezeSchema).min(0).max(10) })"), filename: capabilityFile },
    { code: complete(), filename: capabilityFile },
    // Search's shape, in the descriptor the search builder registers.
    { code: search(), filename: capabilityFile },
    { code: search(`input: z.strictObject({ text: z.string(), ${PAGED} })`, SEARCH_OUTPUT), filename: capabilityFile },
    { code: list("input: listInput()"), filename: capabilityFile },
    { code: list('input: listInput({ sort: ["name"] })'), filename: capabilityFile },
    { code: list(`input: z.strictObject({ ${PAGED} })`, HAND_OUTPUT), filename: capabilityFile },
    {
      code: list("input: z.strictObject({ page: z.number(), page_size: z.literal([10, 20]).default(10) })"),
      filename: capabilityFile,
    },
    {
      code: list("input: z.strictObject({ page: z.number(), page_size: z.union([z.literal(10), z.literal(50)]) })"),
      filename: capabilityFile,
    },
    // A schema defined elsewhere is the shared gap in descriptor.ts, not a finding.
    { code: list("input: ListFirmsInput"), filename: capabilityFile },
    // Outside a paged capability the paging names are ordinary fields.
    {
      code: complete().replace(IN, "input: z.strictObject({ limit: z.number(), offset: z.number(), skip: z.boolean() })"),
      filename: capabilityFile,
    },
  ],
  invalid: [
    {
      // A list that drops `total_items` for `more` is not search.
      code: list("input: listInput()", SEARCH_OUTPUT),
      filename: capabilityFile,
      errors: [{ messageId: "missingResponseField", data: { field: "total_items" } }, { messageId: "listMore" }],
    },
    {
      // A list that adds `more` beside its total.
      code: list("input: listInput()", HAND_OUTPUT.replace("total_items: z.number()", "total_items: z.number(), more: z.boolean()")),
      filename: capabilityFile,
      errors: [{ messageId: "listMore" }],
    },
    {
      // Search's builders under `define()`: the app's one search comes from `defineSearch()`.
      code: list("input: searchInput({ resource_types })", "output: searchOutput({ resource_types, match_reasons })"),
      filename: capabilityFile,
      errors: [
        { messageId: "searchShape", data: { builder: "searchInput" } },
        { messageId: "searchShape", data: { builder: "searchOutput" } },
      ],
    },
    {
      // Search returns no exact total, and pages by `page` and `page_size`.
      code: search("input: z.strictObject({ text: z.string(), offset: z.number() })", HAND_OUTPUT),
      filename: capabilityFile,
      errors: [
        { messageId: "searchPaging" },
        { messageId: "cursorParam", data: { field: "offset" } },
        { messageId: "searchField", data: { field: "more" } },
        { messageId: "searchTotal" },
      ],
    },
    {
      // A list's builders are not search's shape.
      code: search("input: listInput()", "output: listOutput(Card)"),
      filename: capabilityFile,
      errors: [{ messageId: "searchPaging" }, { messageId: "searchField", data: { field: "more" } }],
    },
    {
      // The continuation builders with no declared reason.
      code: list("input: continuationInput()", "output: continuationOutput(EventSchema)"),
      filename: capabilityFile,
      errors: [
        { messageId: "undeclaredContinuation", data: { field: "continuationInput" } },
        { messageId: "undeclaredContinuation", data: { field: "continuationOutput" } },
      ],
    },
    {
      // A hand-written next on a page-number list is an undeclared cursor.
      code: list("input: listInput()", HAND_OUTPUT.replace("total_items: z.number()", "total_items: z.number(), next: z.string().nullable()")),
      filename: capabilityFile,
      errors: [{ messageId: "undeclaredContinuation", data: { field: "next" } }],
    },
    {
      // An undeclared cursor in the continuation form's own spelling.
      code: list(CONTINUED_INPUT, CONTINUED_OUTPUT),
      filename: capabilityFile,
      errors: [
        { messageId: "missingPaging" },
        { messageId: "cursorParam", data: { field: "cursor" } },
        { messageId: "missingResponseField", data: { field: "page" } },
        { messageId: "missingResponseField", data: { field: "total_items" } },
        { messageId: "undeclaredContinuation", data: { field: "next" } },
      ],
    },
    {
      code: continued(undefined, undefined, 'continuation: { reason: "convenience" },'),
      filename: capabilityFile,
      errors: [{ messageId: "continuationReason", data: { reasons: "append_only, vendor_cursor" } }],
    },
    {
      // A reason the rule cannot read is not one from the set.
      code: continued(undefined, undefined, "continuation: { reason: REASON },"),
      filename: capabilityFile,
      errors: [{ messageId: "continuationReason" }],
    },
    {
      code: continued(undefined, undefined, "continuation: true,"),
      filename: capabilityFile,
      errors: [{ messageId: "continuationReason" }],
    },
    {
      // A declared continuation answers with next, not a page number and a total.
      code: continued("input: listInput()", "output: listOutput(EventSchema)"),
      filename: capabilityFile,
      errors: [{ messageId: "continuationShape" }, { messageId: "continuationShape" }],
    },
    {
      // A declared reason admits cursor, never offset or limit.
      code: continued(CONTINUED_INPUT.replace("cursor:", "offset: z.number(), limit: z.number(), cursor:"), CONTINUED_OUTPUT),
      filename: capabilityFile,
      errors: [
        { messageId: "cursorParam", data: { field: "offset" } },
        { messageId: "cursorParam", data: { field: "limit" } },
      ],
    },
    {
      code: continued(
        "input: z.strictObject({ cursor: z.string().optional(), page_size: z.number() })",
        CONTINUED_OUTPUT.replace("next: z.string().nullable()", "next_cursor: z.string().nullable()"),
      ),
      filename: capabilityFile,
      errors: [
        { messageId: "openPageSize" },
        { messageId: "continuationField", data: { field: "next" } },
        { messageId: "cursorParam", data: { field: "next_cursor" } },
      ],
    },
    {
      // A bounded set past the largest page size is a list to page.
      code: list("input: z.strictObject({})", "output: z.object({ items: z.array(FreezeSchema).max(51) })"),
      filename: capabilityFile,
      errors: [{ messageId: "boundedTooLarge", data: { largest: "50", max: "51" } }],
    },
    {
      // A bound held in a variable is not read, so the list owes its page fields.
      code: list("input: z.strictObject({})", "output: z.object({ items: z.array(FreezeSchema).max(LIMIT) })"),
      filename: capabilityFile,
      errors: [
        { messageId: "missingPaging" },
        { messageId: "missingResponseField", data: { field: "page" } },
        { messageId: "missingResponseField", data: { field: "page_size" } },
        { messageId: "missingResponseField", data: { field: "total_items" } },
      ],
    },
    {
      // A bounded array beside a paging field is a paged list, which owes the rest.
      code: list("input: listInput()", "output: z.object({ items: z.array(FreezeSchema).max(10), page: z.number() })"),
      filename: capabilityFile,
      errors: [
        { messageId: "missingResponseField", data: { field: "page_size" } },
        { messageId: "missingResponseField", data: { field: "total_items" } },
      ],
    },
    {
      code: list("input: z.strictObject({ limit: z.number(), cursor: z.string() })"),
      filename: capabilityFile,
      errors: [
        { messageId: "missingPaging" },
        { messageId: "cursorParam", data: { field: "limit" } },
        { messageId: "cursorParam", data: { field: "cursor" } },
      ],
    },
    {
      // A cursor-paged output makes its input paged too.
      code: complete()
        .replace(IN, "input: z.strictObject({ offset: z.number(), skip: z.number() })")
        .replace(OUT, "output: z.object({ firms: z.array(FirmSchema), cursor: z.string() })"),
      filename: capabilityFile,
      errors: [
        { messageId: "cursorParam", data: { field: "offset" } },
        { messageId: "cursorParam", data: { field: "skip" } },
        { messageId: "cursorParam", data: { field: "cursor" } },
      ],
    },
    {
      code: complete().replace(OUT, "output: z.object({ firm: FirmSchema, next_cursor: z.string() })"),
      filename: capabilityFile,
      errors: [{ messageId: "cursorParam", data: { field: "next_cursor" } }],
    },
    {
      code: list("input: z.object({ offset: z.number() })"),
      filename: capabilityFile,
      errors: [{ messageId: "missingPaging" }, { messageId: "cursorParam", data: { field: "offset" } }],
    },
    {
      code: list("input: z.looseObject({ page: z.number() })"),
      filename: capabilityFile,
      errors: [{ messageId: "missingPaging" }],
    },
    {
      // A list with no paging input at all.
      code: list("input: z.strictObject({ name: z.string() })"),
      filename: capabilityFile,
      errors: [{ messageId: "missingPaging" }],
    },
    {
      code: list("input: z.string().array()"),
      filename: capabilityFile,
      errors: [{ messageId: "missingPaging" }],
    },
    {
      // A hand-written list output missing the fields Carbon reads.
      code: list("input: listInput()", "output: z.object({ items: z.array(FirmSchema) })"),
      filename: capabilityFile,
      errors: [
        { messageId: "missingResponseField", data: { field: "page" } },
        { messageId: "missingResponseField", data: { field: "page_size" } },
        { messageId: "missingResponseField", data: { field: "total_items" } },
      ],
    },
    {
      code: list("input: z.strictObject({ page: z.number(), page_size: z.number().max(50).default(50) })"),
      filename: capabilityFile,
      errors: [{ messageId: "openPageSize" }],
    },
    {
      code: list("input: z.strictObject({ page: z.number(), page_size: z.literal([10, 200]) })"),
      filename: capabilityFile,
      errors: [{ messageId: "openPageSize" }],
    },
    {
      code: list("input: z.strictObject({ page: z.number(), page_size: z.literal(SIZES) })"),
      filename: capabilityFile,
      errors: [{ messageId: "openPageSize" }],
    },
  ],
});

// RuleTester types `options` against the full `Options`; `define` and `predicate` repeat the defaults.
const activated = {
  define: ["define", "defineCapability"],
  resources: ["deal_room"],
  predicate: "visible",
};

tester.run("visibility-declared", visibilityDeclared, {
  valid: [
    // Inert until an app activates visibility, which is the reference model.
    {
      code: complete().replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })"),
      filename: capabilityFile,
    },
    {
      code: complete(
        'visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" },',
      ).replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })"),
      filename: capabilityFile,
      options: [activated],
    },
    {
      code: complete(
        'visibility: { none: true, reason: "the room index is visible to every signed-in user" },',
      ).replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })"),
      filename: capabilityFile,
      options: [activated],
    },
    {
      // The predicate applied by a call, not named in prose.
      code: complete(
        'visibility: { resource: "deal_room", relation: ["member"], list: true },',
      ).replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })") + "\nexport const open = (rows, ctx) => rows.filter((row) => visible(row, ctx));",
      filename: capabilityFile,
      options: [activated],
    },
    {
      // Owner-private data: the row's own column is the relation (`AUTHZ-10`).
      name: "visibility-declared accepts the owner form",
      code: complete('visibility: { owner: "owner_sub" },').replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.strictObject({ deal_room_id: z.string() })",
      ),
      filename: capabilityFile,
      options: [activated],
    },
    {
      name: "visibility-declared accepts the owner list form whose file applies the predicate",
      code: complete('visibility: { owner: "owner_sub", list: true },').replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.strictObject({ deal_room_id: z.string() })",
      ) + "\nexport const mine = (ctx) => rooms.where(ctx.visible(\"deal_room\"));",
      filename: capabilityFile,
      options: [activated],
    },
  ],
  invalid: [
    {
      code: complete().replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.strictObject({ deal_room_id: z.string() })",
      ),
      filename: capabilityFile,
      options: [activated],
      errors: [{ messageId: "missingVisibility", data: { resource: "deal_room" } }],
    },
    {
      code: complete('visibility: { none: true },').replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.strictObject({ deal_room_id: z.string() })",
      ),
      filename: capabilityFile,
      options: [activated],
      errors: [{ messageId: "unreasonedOptOut" }],
    },
    {
      code: complete(
        'visibility: { resource: "deal_room", relation: ["member"], list: true },',
      ).replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })"),
      filename: capabilityFile,
      options: [activated],
      errors: [{ messageId: "listWithoutPredicate" }],
    },
    {
      // The word in a comment, or in another identifier, applies nothing; a call does.
      code: complete(
        'visibility: { resource: "deal_room", relation: ["member"], list: true },',
      ).replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })") + "\n// rows are screened by visible(",
      filename: capabilityFile,
      options: [activated],
      errors: [{ messageId: "listWithoutPredicate" }],
    },
    {
      code: complete(
        'visibility: { resource: "deal_room", relation: ["member"], list: true },',
      ).replace("input: z.strictObject({ name: z.string() })", "input: z.strictObject({ deal_room_id: z.string() })") + "\nconst shown = rows.filter((row) => rowIsVisible(row));",
      filename: capabilityFile,
      options: [activated],
      errors: [{ messageId: "listWithoutPredicate" }],
    },
    {
      name: "visibility-declared fails the owner list form whose file never applies the predicate",
      code: complete('visibility: { owner: "owner_sub", list: true },').replace(
        "input: z.strictObject({ name: z.string() })",
        "input: z.strictObject({ deal_room_id: z.string() })",
      ),
      filename: capabilityFile,
      options: [activated],
      errors: [{ messageId: "listWithoutPredicate" }],
    },
  ],
});

tester.run("no-role-gate-nested", nestedRoleGate, {
  valid: [
    { code: "if (input.principal.scopes.includes(SCOPE)) { read(); }", filename: capabilityFile },
    { code: "const names = directory.group.roles;", filename: capabilityFile },
    { code: "const why = input.principal.roles.join(', ');", filename: "/repo/apps/kernel/ui/grants.tsx" },
    { code: "const { firm: { roles } } = input;", filename: capabilityFile },
    // `no-role-gate` reports these; a finding is not reported twice.
    { code: "if (ctx.claims.roles.includes('admin')) { go(); }", filename: capabilityFile },
    { code: "const { roles } = ctx.principal;", filename: capabilityFile },
  ],
  invalid: [
    "if (input.principal.roles.includes('admin')) { go(); }",
    "if (req.auth.roles.includes('admin')) { go(); }",
    "if (c.var.claims?.roles.includes('admin')) { go(); }",
    "const { claims: { roles } } = ctx; if (roles.includes('admin')) { go(); }",
    "const { principal: { roles } } = input;",
    "const { roles } = input.principal;",
  ].map((code) => ({ code, filename: capabilityFile, errors: [{ messageId: "roleRead" as const }] })),
});

tester.run("no-role-gate", noRoleGate, {
  valid: [
    { code: "if (ctx.scopes.includes(SCOPES.CRM_FIRM_READ)) { read(); }", filename: capabilityFile },
    // The kernel console is what the claim is in the token for.
    { code: "const why = ctx.roles.join(', ');", filename: "/repo/apps/kernel/ui/grants.tsx" },
    // Declaring the field is not reading it.
    { code: "interface AuthzContext { roles: readonly string[] }", filename: capabilityFile },
    // A destructure off something the objects list does not name.
    { code: "const { roles } = firm;", filename: capabilityFile },
    // Some other field off a context is not this rule's business.
    { code: "const { scopes } = ctx;", filename: capabilityFile },
  ],
  invalid: [
    {
      code: "if (ctx.roles.includes('crm.admin')) { deleteEverything(); }",
      filename: capabilityFile,
      errors: [{ messageId: "roleRead", data: { expression: "ctx.roles" } }],
    },
    {
      code: "const admin = claims['roles'].includes('admin');",
      filename: capabilityFile,
      errors: [{ messageId: "roleRead" }],
    },
    {
      // A destructure is a read of the field, not an untracked local.
      code: "const { roles } = ctx; if (roles.includes('crm.admin')) { deleteEverything(); }",
      filename: capabilityFile,
      errors: [{ messageId: "roleRead", data: { expression: "ctx.roles" } }],
    },
    {
      // Reported at the key, whatever the local is called.
      code: "const { roles: granted } = claims; return granted.includes('admin');",
      filename: capabilityFile,
      errors: [{ messageId: "roleRead", data: { expression: "claims.roles" } }],
    },
  ],
});

tester.run("no-invoker-in-capability", noInvoker, {
  valid: [
    // The handler's own path between capabilities.
    { code: "export const handler = (input, ctx) => ctx.invoke(readFirm, input);", filename: capabilityFile },
    // A surface is where the invoker belongs.
    { code: 'import { invoke } from "../runtime.js"; import { createInvoker } from "@yourfriendaaron/capability";', filename: surfaceFile },
    // A type carries no call.
    { code: 'import type { createInvoker } from "@yourfriendaaron/capability"; import { type invoke, define } from "../runtime.js";', filename: capabilityFile },
    { code: 'import { define } from "@yourfriendaaron/capability"; export { readFirm } from "./read.js";', filename: capabilityFile },
    { code: 'import { run } from "../runtime.js";', filename: capabilityFile, options: [{ capabilities: ["**/src/capabilities/**"], invokers: ["invoke"] }] },
    // A default import under a neutral local name names nothing; a namespace member outside the list neither.
    { code: 'import start from "../runtime.js"; import * as runtime from "../runtime.js"; runtime.start(ports);', filename: capabilityFile },
  ],
  invalid: [
    {
      code: 'import { createInvoker } from "@yourfriendaaron/capability";',
      filename: capabilityFile,
      errors: [{ messageId: "invokerInCapability", data: { name: "createInvoker" } }],
    },
    {
      // The app's exported invoker, under an alias too.
      code: 'import { invoke as run } from "../runtime.js"; export const handler = (input, ctx) => run(eraseFirm, input, ctx, { surface: "job" });',
      filename: capabilityFile,
      errors: [{ messageId: "invokerInCapability", data: { name: "invoke" } }],
    },
    {
      code: 'export { invoker } from "../runtime.js";',
      filename: capabilityFile,
      errors: [{ messageId: "invokerInCapability", data: { name: "invoker" } }],
    },
    {
      code: 'import * as capability from "@yourfriendaaron/capability"; const run = capability.createInvoker(ports);',
      filename: capabilityFile,
      errors: [{ messageId: "invokerInCapability", data: { name: "createInvoker" } }],
    },
    {
      // A default import under a listed local name, and a listed name read off a namespace.
      code: 'import invoker from "../runtime.js";',
      filename: capabilityFile,
      errors: [{ messageId: "invokerInCapability", data: { name: "invoker" } }],
    },
    {
      code: 'import * as runtime from "../runtime.js"; export const handler = (input, ctx) => runtime.invoke(readFirm, input, ctx);',
      filename: capabilityFile,
      errors: [{ messageId: "invokerInCapability", data: { name: "invoke" } }],
    },
    {
      code: 'import { run } from "../runtime.js";',
      filename: capabilityFile,
      options: [{ capabilities: ["**/src/capabilities/**"], invokers: ["run"] }],
      errors: [{ messageId: "invokerInCapability", data: { name: "run" } }],
    },
  ],
});
