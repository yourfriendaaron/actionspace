/**
 * `confirmation-stages-inbox` (`CAP-30c`). A capability that declares
 * `confirmation` stages its act: the handler records the staged act as the
 * app's own record and dispatches a `kernel.inbox` effect for it, so the
 * inbox item reaches its confirmer after commit and through the dispatch
 * check (`SEC-30`). A handler that posts to the inbox itself, or forgets to,
 * leaves a demoted requester's agent able to reach a confirmer, or leaves the
 * confirmer never asked.
 *
 * Reported: a `define()` object literal with a `confirmation` key whose
 * handler, written inline or as a function this file declares, makes no
 * `*.dispatch({ provider: … })` call naming the inbox provider (the string
 * `kernel.inbox`, or a name in `providers`, `KERNEL_INBOX_PROVIDER` by
 * default); and one whose handler this rule cannot read (imported, or built
 * at run time), since the staging is then unseen.
 *
 * The record is held at run time: the inbox effect loads the post from the
 * app's staged-act record and fails the send when there is none
 * (`withInboxEffects`).
 *
 * Not caught: a dispatch in a helper the handler calls (dispatch from the
 * handler itself), a provider computed at run time, a dispatch on a path the
 * handler may skip. Test files are skipped: a test declares a confirmation
 * to drive admission.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { childrenOf, memberOf, objectFacts, textOf, withoutTypeWrappers } from "../ast.js";
import { descriptorOf } from "../descriptor.js";
import { classifyFile, located } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ define: string[]; providers: string[]; tests?: string[] }];
type MessageIds = "noInboxDispatch" | "handlerUnread";

const INBOX = "kernel.inbox";

type FunctionNode = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression | TSESTree.FunctionDeclaration;

const isFunction = (node: TSESTree.Node | undefined): node is FunctionNode =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration";

export default createRule<Options, MessageIds>({
  name: "confirmation-stages-inbox",
  meta: {
    type: "problem",
    docs: {
      description: "A capability that declares confirmation dispatches a kernel.inbox effect for its staged act from its handler.",
      enforces: ["CAP-30c"],
    },
    messages: {
      noInboxDispatch:
        `This capability declares confirmation, and its handler dispatches no kernel.inbox effect, so its confirmer is never asked through the dispatch check. Record the staged act and call ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: <staged act id>, idempotency_key }): ${cite("CAP-30c")}.`,
      handlerUnread:
        `This capability declares confirmation, and its handler is not written here, so its staging cannot be read. Write the handler inline, or as a function this file declares, and dispatch its kernel.inbox effect there: ${cite("CAP-30c")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          define: { type: "array", items: { type: "string" } },
          providers: { type: "array", items: { type: "string" } },
          tests: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ define: ["define", "defineCapability"], providers: ["KERNEL_INBOX_PROVIDER"] }],
  create(context, [options]) {
    if (located(context, options.tests, classifyFile(context).isTest)) return {};
    const providers = new Set(options.providers);
    const declared = new Map<string, FunctionNode>();

    /** A function this file declares under `name`: a declaration or a `const` bound to one. */
    const remember = (name: string, node: TSESTree.Node | null | undefined): void => {
      const value = withoutTypeWrappers(node);
      if (isFunction(value)) declared.set(name, value);
    };

    const namesInbox = (node: TSESTree.Node | undefined): boolean => {
      const value = withoutTypeWrappers(node);
      if (textOf(value) === INBOX) return true;
      if (value?.type === "Identifier") return providers.has(value.name);
      const member = memberOf(value);
      return member !== undefined && providers.has(member);
    };

    /** A `*.dispatch({ provider })` call naming the inbox, anywhere under `root`. */
    const dispatchesInbox = (root: TSESTree.Node): boolean => {
      let found = false;
      const visit = (node: TSESTree.Node): void => {
        if (found) return;
        if (node.type === "CallExpression" && memberOf(node.callee) === "dispatch") {
          const first = withoutTypeWrappers(node.arguments[0]);
          if (first?.type === "ObjectExpression" && namesInbox(objectFacts(first).get("provider")?.value)) {
            found = true;
            return;
          }
        }
        childrenOf(node, context.sourceCode.visitorKeys).forEach(visit);
      };
      visit(root);
      return found;
    };

    const pending: { report: TSESTree.Node; handler: TSESTree.Node | undefined }[] = [];

    return {
      FunctionDeclaration(node: TSESTree.FunctionDeclaration) {
        if (node.id !== null) declared.set(node.id.name, node);
      },
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        if (node.id.type === "Identifier") remember(node.id.name, node.init);
      },
      CallExpression(node: TSESTree.CallExpression) {
        const descriptor = descriptorOf(node, options.define);
        if (descriptor === undefined) return;
        const facts = objectFacts(descriptor);
        const confirmation = facts.get("confirmation");
        if (confirmation === undefined) return;
        const handler = facts.get("handler");
        if (handler === undefined && facts.hasSpread) return;
        pending.push({ report: confirmation, handler: handler?.value });
      },
      // Read at the end, so a handler declared below its descriptor is found.
      "Program:exit"() {
        for (const { report, handler } of pending) {
          const value = withoutTypeWrappers(handler);
          const fn = isFunction(value) ? value : value?.type === "Identifier" ? declared.get(value.name) : undefined;
          if (fn === undefined) context.report({ node: report, messageId: "handlerUnread" });
          else if (!dispatchesInbox(fn.body)) context.report({ node: report, messageId: "noInboxDispatch" });
        }
      },
    };
  },
});
