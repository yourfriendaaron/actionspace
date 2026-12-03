/**
 * `capability-descriptor-complete`: the descriptor is the contract. Checks each
 * `define({ … })` literal against the rules in `meta.messages`.
 *
 * The runtime's `assertDescriptorComplete` is the authority; this fires earlier
 * (editor, unimported files) but reads only call-site literals.
 *
 * Not caught: spread- or helper-built descriptors, whether `side_effects` and
 * `confirmed_by` are true (`CAP-08`, `CAP-15`), a `surfaces_reason` that
 * excuses nothing, and rate limit values (a registry snapshot diff).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { cite } from "../../cite.js";
import { objectFacts, textsOf } from "../ast.js";
import { descriptorOf } from "../descriptor.js";

type Options = [{ define: string[] }];
type MessageIds =
  | "missingField"
  | "dataClassOffLadder"
  | "missingReversal"
  | "unreasonedOptOut"
  | "anySchema"
  | "openInputObject"
  | "unqualifiedResourceType"
  | "agentExposureUnbounded"
  | "domainDisagreement"
  | "scopeNotSingle"
  | "confirmationOffSet"
  | "hostConfirmedModelWork"
  | "mcpAgainstFact"
  | "surfaceAgainstFact";

const REQUIRED: readonly { field: string; rule: string }[] = [
  { field: "name", rule: "CAP-05" },
  { field: "title", rule: "CAP-05" },
  { field: "summary", rule: "CAP-05" },
  { field: "required_scope", rule: "AUTHZ-05" },
  { field: "side_effects", rule: "CAP-08" },
  { field: "data_class", rule: "CAP-16" },
  { field: "resource_type", rule: "CAP-27" },
  { field: "input", rule: "CAP-06" },
  { field: "output", rule: "CAP-06" },
  // `CAP-10` names the handler's purity, which is advice; a descriptor without one is incomplete.
  { field: "handler", rule: "CAP-05" },
];

/** `CAP-27`: one app serves many domains, so the name carries its domain. */
const QUALIFIED_RESOURCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

/** `CAP-06`. Matched over the input's text so a nested object counts too. */
const OPEN_OBJECT = /\bz\s*\.\s*(?:object|looseObject)\s*\(/;

/** `CAP-15`: who holds the confirmation that completes the action. */
const CONFIRMATIONS = new Set(["app", "host", "none"]);

/** `CAP-08`: either keeps a capability off `mcp` (`MCP-15`). */
const MODEL_EFFECTS = ["inference", "learning"] as const;

/** `CAP-16`. */
const DATA_CLASSES = new Set(["public", "internal", "confidential", "restricted"]);

export default createRule<Options, MessageIds>({
  name: "capability-descriptor-complete",
  meta: {
    type: "problem",
    docs: {
      description: "A define() call declares every field the capability contract requires.",
      enforces: ["CAP-05", "CAP-06", "CAP-07", "CAP-08", "CAP-09", "CAP-15", "CAP-16", "CAP-17", "CAP-19", "CAP-21", "CAP-25", "CAP-27", "API-12", "MCP-15", "AUTHZ-05", "AUD-06"],
    },
    messages: {
      missingField:
        "The descriptor is missing '{{field}}': {{rule}}. The descriptor is complete before the handler is written.",
      dataClassOffLadder:
        `data_class '{{value}}' is not on the data_class ladder (public, internal, confidential, restricted). A typo here drops the capability below the audit threshold: ${cite("CAP-16")}.`,
      missingReversal:
        `side_effects includes 'destructive', so a reversal is required: name the capability that undoes it, or opt out with a reason in the field: ${cite("CAP-21")}.`,
      unreasonedOptOut:
        `A '{{field}}' opt-out carries its reason in the field, so the reason reaches the registry snapshot: ${cite("CAP-17")}, ${cite("CAP-19")}.`,
      anySchema:
        `An unconstrained schema on '{{field}}' validates nothing. Output validation is what stops a handler leaking a column somebody added last week: ${cite("CAP-06")}.`,
      openInputObject:
        `An input object is closed at every level: write z.strictObject(). z.object() strips an unknown key and z.looseObject() keeps it, so API-12's rejection of a typo'd filter holds nowhere, and a refinement that rejects the key does not reach the published schema: ${cite("CAP-06")}.`,
      unqualifiedResourceType:
        `resource_type '{{value}}' is not domain-qualified. It is one member of the domain's resource-type enum, <domain>.<resource>, because one deployed app serves many domains and resource.type is what a forensic query pivots on: ${cite("CAP-27")}.`,
      agentExposureUnbounded:
        `A restricted destructive capability on the 'mcp' surface declares its bound: a max_batch, or a reversal naming the capability that undoes it: ${cite("CAP-25")}, ${cite("CAP-15")}. Omit 'mcp' and the default keeps it off the agent surface.`,
      scopeNotSingle:
        `required_scope is a single scope string. An operation needing two unrelated capabilities is two operations: ${cite("CAP-07")}.`,
      confirmationOffSet:
        `confirmed_by '{{value}}' is not one of app, host, none. It names who holds the confirmation that completes the action, and the surfaces are derived from it: ${cite("CAP-15")}.`,
      hostConfirmedModelWork:
        `confirmed_by 'host' places this on the 'mcp' surface, and side_effects '{{effect}}' keeps it off: nothing on the host surface requires the app's inference or a learning write: ${cite("MCP-15")}, ${cite("CAP-15")}.`,
      mcpAgainstFact:
        `surfaces names 'mcp', which {{fact}} withholds. An action offered on 'mcp' completes there under the host's model and approval, so no surfaces_reason excuses it: drop the surface: ${cite("CAP-15")}, ${cite("MCP-15")}.`,
      surfaceAgainstFact:
        `surfaces names '{{surface}}', which confirmed_by 'host' withholds. Drop the surface, or record why in surfaces_reason, so the reason reaches the registry snapshot and the surface matrix: ${cite("CAP-15")}, ${cite("MCP-15")}.`,
      domainDisagreement:
        `audit_action '{{auditAction}}' and resource_type '{{resourceType}}' name different domains, '{{auditDomain}}' and '{{resourceDomain}}'. One capability is in one domain: DATA-05 takes its connection handle from resource_type and AUD-06 files its audit row under audit_action: ${cite("CAP-09")}, ${cite("CAP-27")}. Omit audit_action for the default.`,
    },
    schema: [
      {
        type: "object",
        properties: { define: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ define: ["define", "defineCapability"] }],
  create(context, [options]) {
    const checkOptOut = (property: TSESTree.Property | undefined, field: string): void => {
      if (property === undefined || property.value.type !== "ObjectExpression") return;
      const none = objectFacts(property.value).get("none");
      if (none === undefined) return;
      const reason = objectFacts(property.value).get("reason");
      const empty =
        reason === undefined ||
        (reason.value.type === "Literal" &&
          typeof reason.value.value === "string" &&
          reason.value.value.trim() === "");
      if (empty) context.report({ node: property, messageId: "unreasonedOptOut", data: { field } });
    };

    const checkSchema = (property: TSESTree.Property | undefined, field: string): void => {
      if (property === undefined) return;
      const text = context.sourceCode.getText(property.value);
      if (/\bz\s*\.\s*any\s*\(/.test(text) || /\bz\s*\.\s*unknown\s*\(/.test(text)) {
        context.report({ node: property, messageId: "anySchema", data: { field } });
      }
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const descriptor = descriptorOf(node, options.define);
        if (descriptor === undefined) return;
        const facts = objectFacts(descriptor);

        // A spread can supply anything, so absence stops being evidence.
        if (!facts.hasSpread) {
          for (const { field, rule } of REQUIRED) {
            if (facts.get(field) === undefined) {
              context.report({ node: descriptor, messageId: "missingField", data: { field, rule: cite(rule) } });
            }
          }
        }

        const dataClass = facts.get("data_class");
        if (
          dataClass?.value.type === "Literal" &&
          typeof dataClass.value.value === "string" &&
          !DATA_CLASSES.has(dataClass.value.value)
        ) {
          context.report({
            node: dataClass,
            messageId: "dataClassOffLadder",
            data: { value: dataClass.value.value },
          });
        }

        const scope = facts.get("required_scope");
        if (scope?.value.type === "ArrayExpression") {
          context.report({ node: scope, messageId: "scopeNotSingle" });
        }

        const sideEffects = facts.get("side_effects");
        const effects = textsOf(sideEffects?.value);
        const rateLimit = facts.get("rate_limit");
        if (effects.includes("destructive") && facts.get("reversal") === undefined && !facts.hasSpread) {
          context.report({ node: sideEffects ?? descriptor, messageId: "missingReversal" });
        }

        checkOptOut(rateLimit, "rate_limit");
        checkOptOut(facts.get("visibility"), "visibility");
        const input = facts.get("input");
        checkSchema(input, "input");
        checkSchema(facts.get("output"), "output");

        // `CAP-06`: input only; the output stays open on purpose.
        if (input !== undefined && OPEN_OBJECT.test(context.sourceCode.getText(input.value))) {
          context.report({ node: input, messageId: "openInputObject" });
        }

        const resourceType = facts.get("resource_type");
        const resourceTypeValue =
          resourceType?.value.type === "Literal" && typeof resourceType.value.value === "string"
            ? resourceType.value.value
            : undefined;
        if (
          resourceType !== undefined &&
          resourceTypeValue !== undefined &&
          !QUALIFIED_RESOURCE_TYPE.test(resourceTypeValue)
        ) {
          context.report({
            node: resourceType,
            messageId: "unqualifiedResourceType",
            data: { value: resourceTypeValue },
          });
        }

        // `CAP-09`. Only literals; a member expression is the runtime's to check.
        const auditAction = facts.get("audit_action");
        const auditActionValue =
          auditAction?.value.type === "Literal" && typeof auditAction.value.value === "string"
            ? auditAction.value.value
            : undefined;
        if (
          auditAction !== undefined &&
          auditActionValue !== undefined &&
          resourceTypeValue !== undefined &&
          QUALIFIED_RESOURCE_TYPE.test(resourceTypeValue) &&
          auditActionValue.includes(".")
        ) {
          const auditDomain = auditActionValue.slice(0, auditActionValue.indexOf("."));
          const resourceDomain = resourceTypeValue.slice(0, resourceTypeValue.indexOf("."));
          if (auditDomain !== resourceDomain) {
            context.report({
              node: auditAction,
              messageId: "domainDisagreement",
              data: {
                auditAction: auditActionValue,
                resourceType: resourceTypeValue,
                auditDomain,
                resourceDomain,
              },
            });
          }
        }

        // `CAP-25` against `CAP-15`, where `mcp` is named explicitly.
        const dataClassValue =
          dataClass?.value.type === "Literal" ? dataClass.value.value : undefined;
        const surfaces = textsOf(facts.get("surfaces")?.value);
        const reversal = facts.get("reversal");
        const namesReversingCapability =
          reversal?.value.type === "ObjectExpression" &&
          objectFacts(reversal.value).get("capability") !== undefined;
        if (
          dataClassValue === "restricted" &&
          effects.includes("destructive") &&
          surfaces.includes("mcp") &&
          facts.get("max_batch") === undefined &&
          !namesReversingCapability &&
          !facts.hasSpread
        ) {
          context.report({ node: facts.get("surfaces") ?? descriptor, messageId: "agentExposureUnbounded" });
        }

        // `CAP-15`, `MCP-15`: `mcp` is never named where a fact withholds it; `ui` or `rest` under `host` says why.
        const confirmedBy = facts.get("confirmed_by");
        const confirmation =
          confirmedBy?.value.type === "Literal" && typeof confirmedBy.value.value === "string"
            ? confirmedBy.value.value
            : undefined;
        const modelEffect = MODEL_EFFECTS.find((effect) => effects.includes(effect));
        if (confirmedBy !== undefined && confirmation !== undefined && !CONFIRMATIONS.has(confirmation)) {
          context.report({ node: confirmedBy, messageId: "confirmationOffSet", data: { value: confirmation } });
        }
        if (confirmedBy !== undefined && confirmation === "host" && modelEffect !== undefined) {
          context.report({ node: confirmedBy, messageId: "hostConfirmedModelWork", data: { effect: modelEffect } });
        }

        const surfacesProperty = facts.get("surfaces");
        if (surfacesProperty === undefined) return;
        const mcpWithheldBy =
          confirmation === "app"
            ? "confirmed_by 'app'"
            : modelEffect !== undefined
              ? `side_effects '${modelEffect}'`
              : undefined;
        if (mcpWithheldBy !== undefined && surfaces.includes("mcp")) {
          context.report({ node: surfacesProperty, messageId: "mcpAgainstFact", data: { fact: mcpWithheldBy } });
        }

        const reason = facts.get("surfaces_reason");
        const reasoned =
          reason !== undefined &&
          !(reason.value.type === "Literal" &&
            (typeof reason.value.value !== "string" || reason.value.value.trim() === ""));
        // A spread can supply the reason, so its absence stops being evidence.
        if (confirmation === "host" && !reasoned && !facts.hasSpread) {
          for (const surface of ["ui", "rest"]) {
            if (surfaces.includes(surface)) {
              context.report({ node: surfacesProperty, messageId: "surfaceAgainstFact", data: { surface } });
            }
          }
        }
      },
    };
  },
});
