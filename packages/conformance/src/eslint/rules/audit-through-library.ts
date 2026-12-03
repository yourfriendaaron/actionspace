/**
 * `audit-through-library`: an app's audit rows are written by the pipeline and
 * delivered by `createOutboxDrain`, and nothing else in the app touches them
 * (`AUD-01a`, `AUD-06a`, `AUD-08a`, and the delivery half of `AUD-10`). The
 * composition root is the one place an app wires an emitter or an outbox; the
 * drain job is the one place it wires the drain; the operator script lists
 * and re-drives quarantined rows. In every other file of an app this reports:
 *
 * - a name of the emitter side of the library (`AuditEmitter`,
 *   `AuditEnvelope`, `AuditOutbox`, `createKernelAuditEmitter`,
 *   `createOutboxDrain`, …), as an import under any alias, a type, a member
 *   or a quoted key: an emitter of the app's own skips the pipeline's row;
 * - a name of the outbox reader (`createPgAuditOutboxReader`,
 *   `AuditOutboxDrain`, `StagedAuditRow`, …) or the outbox table, in code or
 *   in SQL text of any case: the outbox is a delivery buffer, read for
 *   nothing else.
 *
 * In every file of an app, the root and the drain job included, it reports:
 *
 * - an audit envelope as an object literal: `action`, `result` and
 *   `principal` with a member only an envelope has (`surface`, `request`,
 *   `acting_for`, `correlation_id`, `build_stamp`, or a `principal` that
 *   holds `jti`), or handed to an `emit` or `stage` call. An envelope built
 *   by hand carries a subject and a token id nobody verified, and a result
 *   the handler chose. A policy decision, an approval record or a schema
 *   with the three members is not one;
 * - `markDelivered` or `markQuarantined` read off a reader: called, bound,
 *   or destructured. A drain that marks rows itself can lose one;
 *   `createOutboxDrain` marks only what the kernel took. A reader's own
 *   definition of them passes.
 *
 * The paths are options: by default the root is `src/server.ts` or
 * `src/composition-root.ts`, the drain job `src/jobs/audit-drain.ts` and the
 * operator script `scripts/audit-redrive.*`; an app with other entry points
 * names them, with the reason beside the option.
 *
 * Tests are outside the rule. So is the kernel's audit module
 * (`apps/kernel/src/audit/**`), which is the log: it validates, writes and
 * reads rows in process. The kernel's capabilities, surfaces and domains are
 * read like any app's. What the library then refuses is held by its own
 * tests: `packages/capability/test/operator.test.ts` (no placeholder token
 * id), `audit-annotations.test.ts` (the handler's mark), `ports-wiring.test.ts`
 * (a write with no outbox) and `transaction-seam.test.ts` (the staged row and
 * the drain).
 *
 * Not caught: an audit view built from the kernel's API or the app's own
 * table (`AUD-12`); an emitter or outbox written with no library type and
 * handed to the root by structure; an envelope assembled by assignment or
 * spread, or held in a variable before it is emitted; a drain job that
 * delivers with its own SQL, or an `AuditOutboxDrain` of the app's own that
 * returns rows out of staging order; a name or table built at runtime; an
 * outbox table under a name not in `tables`; code under `packages/`.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { keyOf, memberOf, objectFacts } from "../ast.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [
  {
    apps?: string[];
    kernelAudit: string[];
    tests?: string[];
    compositionRoot: string[];
    drain: string[];
    operatorScripts: string[];
    tables: string[];
  },
];
type MessageIds = "emitterOutsideRoot" | "readerOutsideDrain" | "outboxOutsideDrain" | "envelopeLiteral" | "handRolledDrain";

const EMITTER_NAMES = new Set([
  "AuditEmitter", "AuditEnvelope", "AuditOutbox", "KernelAuditConfig", "createKernelAuditEmitter",
  "AuditEnvelopeRefused", "isAuditEnvelopeRefusal", "assertNoKernelFields", "createOutboxDrain",
  "OutboxDrainReport", "createPgAuditOutbox", "PgAuditOutboxConfig",
]);
const READER_NAMES = new Set([
  "AuditOutboxDrain", "StagedAuditRow", "AuditQuarantineBacklog", "createPgAuditOutboxReader",
  "PgAuditOutboxReader", "QuarantinedAuditRow", "AuditRedriveReport", "drainAuditOutboxToKernel",
  "KernelAuditDrainOptions", "KernelAuditDrainReport",
]);
const DRAIN_MARKS = new Set(["markDelivered", "markQuarantined"]);
const ENVELOPE_KEYS = ["action", "result", "principal"];
/** Members an audit envelope has and a decision, a record or a schema does not. */
const ENVELOPE_ONLY = ["surface", "request", "acting_for", "correlation_id", "build_stamp"];
const EMITS = new Set(["emit", "stage"]);

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The literal is an argument of `emit` or `stage`, or the `envelope` member of one. */
function emitted(node: TSESTree.ObjectExpression): boolean {
  let value: TSESTree.Node = node;
  const parent = value.parent;
  if (parent.type === "Property" && keyOf(parent) === "envelope" && parent.parent.type === "ObjectExpression") {
    value = parent.parent;
  }
  const call = value.parent;
  if (call?.type !== "CallExpression" || !call.arguments.includes(value as never)) return false;
  const method = memberOf(call.callee);
  return method !== undefined && EMITS.has(method);
}

export default createRule<Options, MessageIds>({
  name: "audit-through-library",
  meta: {
    type: "problem",
    docs: {
      description:
        "Outside its composition root and drain job an app names no audit emitter, outbox or envelope, builds no envelope, reads no outbox and marks no row delivered, so the pipeline writes every row and createOutboxDrain delivers it (library tests: packages/capability/test/operator.test.ts, audit-annotations.test.ts, ports-wiring.test.ts, transaction-seam.test.ts).",
      enforces: ["AUD-01a", "AUD-06a", "AUD-08a", "AUD-10"],
    },
    messages: {
      emitterOutsideRoot:
        `'{{name}}' belongs to the audit emitter and outbox, which an app wires only in its composition root or drain job. The pipeline writes the row: ${cite("AUD-01a")}.`,
      readerOutsideDrain:
        `'{{name}}' reads the audit outbox, which only the drain job and the operator script do. The outbox is a delivery buffer, read for nothing else: ${cite("AUD-01a")}.`,
      outboxOutsideDrain:
        `The audit outbox table '{{name}}' is named outside the composition root, the drain job and the operator script. Nothing else reads or writes it: ${cite("AUD-01a")}.`,
      envelopeLiteral:
        `An audit envelope is built by hand here. The pipeline builds every row from the verified context, and a handler adds to its row only through ctx.markIndeterminate and ctx.auditExtra: ${cite("AUD-06a")}, ${cite("AUD-08a")}.`,
      handRolledDrain:
        `'{{name}}' is createOutboxDrain's call: it marks a row only after the kernel took or refused it. Deliver through createOutboxDrain: ${cite("AUD-10")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          apps: { type: "array", items: { type: "string" } },
          kernelAudit: { type: "array", items: { type: "string" } },
          tests: { type: "array", items: { type: "string" } },
          compositionRoot: { type: "array", items: { type: "string" } },
          drain: { type: "array", items: { type: "string" } },
          operatorScripts: { type: "array", items: { type: "string" } },
          tables: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      kernelAudit: ["**/apps/kernel/src/audit/**"],
      compositionRoot: ["**/src/server.ts", "**/src/composition-root.ts"],
      drain: ["**/src/jobs/audit-drain.ts"],
      operatorScripts: ["**/scripts/audit-redrive.*"],
      tables: ["audit_outbox"],
    },
  ],
  create(context, [options]) {
    const here = classifyFile(context);
    if (!located(context, options.apps, here.app !== undefined)) return {};
    if (matchesFile(context, options.kernelAudit) || located(context, options.tests, here.isTest)) return {};

    const drain = matchesFile(context, options.drain);
    const wires = drain || matchesFile(context, options.compositionRoot);
    const reads = drain || matchesFile(context, options.operatorScripts);
    const tableText =
      options.tables.length === 0
        ? undefined
        : new RegExp(`(?<![A-Za-z0-9_])(${options.tables.map(escaped).join("|")})(?![A-Za-z0-9_])`, "i");

    const tables = new Set(options.tables.map((table) => table.toLowerCase()));
    const seen = new Set<string>();
    const once = (node: TSESTree.Node, messageId: MessageIds, name: string): void => {
      const at = `${String(node.range[0])}:${messageId}`;
      if (seen.has(at)) return;
      seen.add(at);
      context.report({ node, messageId, data: { name } });
    };

    const name = (node: TSESTree.Node, text: string): void => {
      if (EMITTER_NAMES.has(text) && !wires) once(node, "emitterOutsideRoot", text);
      else if (READER_NAMES.has(text) && !reads) once(node, "readerOutsideDrain", text);
      else if (tables.has(text.toLowerCase()) && !wires && !reads) once(node, "outboxOutsideDrain", text);
    };

    const text = (node: TSESTree.Node, value: string): void => {
      if (EMITTER_NAMES.has(value) || READER_NAMES.has(value)) {
        name(node, value);
        return;
      }
      const table = tableText?.exec(value)?.[1];
      if (table !== undefined && !wires && !reads) once(node, "outboxOutsideDrain", table);
    };

    return {
      Identifier(node: TSESTree.Identifier) {
        name(node, node.name);
      },
      Literal(node: TSESTree.Literal) {
        if (typeof node.value === "string") text(node, node.value);
      },
      TemplateElement(node: TSESTree.TemplateElement) {
        text(node, node.value.cooked ?? node.value.raw);
      },
      ObjectExpression(node: TSESTree.ObjectExpression) {
        const held = objectFacts(node);
        if (!ENVELOPE_KEYS.every((key) => held.get(key) !== undefined)) return;
        const principal = held.get("principal")?.value;
        const tokenId = principal?.type === "ObjectExpression" && objectFacts(principal).get("jti") !== undefined;
        if (tokenId || ENVELOPE_ONLY.some((key) => held.get(key) !== undefined) || emitted(node)) {
          context.report({ node, messageId: "envelopeLiteral" });
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        const method = memberOf(node);
        if (method !== undefined && DRAIN_MARKS.has(method)) {
          context.report({ node, messageId: "handRolledDrain", data: { name: method } });
        }
      },
      ObjectPattern(node: TSESTree.ObjectPattern) {
        for (const property of node.properties) {
          const key = keyOf(property);
          if (key !== undefined && DRAIN_MARKS.has(key)) {
            context.report({ node: property, messageId: "handRolledDrain", data: { name: key } });
          }
        }
      },
    };
  },
});
