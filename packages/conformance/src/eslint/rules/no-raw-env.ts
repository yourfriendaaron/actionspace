/**
 * `no-raw-env`: configuration has one door (`SEC-04`). The accessor is the
 * secret inventory rotation (`SEC-18`) depends on, and it validates what a raw
 * read leaves as `string | undefined`.
 *
 * A test is no production configuration, so in a test file (`tests`, the
 * test-runner globs by default) a read of one named variable whose name is
 * not secret-shaped (`process.env.CI`, `process.env["PIPELINE"]`) is
 * admitted: a test may read the environment to find what it runs against. A
 * name carrying `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `KEY`, `CREDENTIAL`,
 * `PRIVATE`, `AUTH`, `COOKIE`, `SESSION`, `SALT`, `PEPPER`, `SIGNING`,
 * `CERT`, `DSN` or `_URL` (a connection string carries its password) is
 * still refused there, and so is the whole bag (`{ ...process.env }`, a
 * computed key), which hands every secret on.
 *
 * Not caught: `const { env } = process`, and a bag passed in as an argument.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { memberOf } from "../ast.js";
import { matchesFile } from "../layout.js";
import { TEST_FILES } from "../expectation.js";
import { cite } from "../../cite.js";

type Options = [{ accessor: string[]; tests?: string[] }];

/** A variable name that holds a secret, or a connection string that carries one. */
const SECRET = /SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|PRIVATE|AUTH|COOKIE|SESSION|SALT|PEPPER|SIGNING|CERT|DSN|_URL$|^URL$/i;
type MessageIds = "rawEnv";

export default createRule<Options, MessageIds>({
  name: "no-raw-env",
  meta: {
    type: "problem",
    docs: {
      description: "Environment variables are read only by the typed configuration accessor.",
      enforces: ["SEC-04"],
    },
    messages: {
      rawEnv:
        `'{{expression}}' reads the environment outside the typed accessor, which is the secret inventory: ${cite("SEC-04")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { accessor: { type: "array", items: { type: "string" } }, tests: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ accessor: ["**/src/config.ts", "**/src/config/**", "**/src/env.ts"] }],
  create(context, [options]) {
    if (matchesFile(context, options.accessor)) return {};
    const inTest = matchesFile(context, options.tests ?? TEST_FILES);

    /** In a test, `env.NAME` for one static, non-secret name. */
    const namedNonSecret = (env: TSESTree.MemberExpression): boolean => {
      if (!inTest) return false;
      const read = env.parent;
      if (read?.type !== "MemberExpression" || read.object !== env) return false;
      const name = memberOf(read);
      return name !== undefined && !SECRET.test(name);
    };

    const report = (node: TSESTree.Node, expression: string): void => {
      context.report({ node, messageId: "rawEnv", data: { expression } });
    };

    const RUNTIMES = new Set(["process", "Bun", "Deno"]);
    const GLOBALS = new Set(["globalThis", "global", "window", "self"]);

    const runtimeName = (node: TSESTree.Node): string | undefined => {
      if (node.type === "Identifier") return RUNTIMES.has(node.name) ? node.name : undefined;
      if (
        node.type === "MemberExpression" &&
        node.property.type === "Identifier" &&
        RUNTIMES.has(node.property.name) &&
        node.object.type === "Identifier" &&
        GLOBALS.has(node.object.name)
      ) {
        return `${node.object.name}.${node.property.name}`;
      }
      return undefined;
    };

    const ENV_MODULES = new Set(["process", "node:process"]);

    return {
      ImportDeclaration(node: TSESTree.ImportDeclaration) {
        if (typeof node.source.value !== "string") return;
        if (!ENV_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const imported =
            specifier.imported.type === "Identifier" ? specifier.imported.name
            : typeof specifier.imported.value === "string" ? specifier.imported.value
            : undefined;
          if (imported !== "env") continue;
          report(specifier, `import { env } from "${node.source.value}"`);
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        // `env` written, quoted or computed from a string literal; `[key]` names nothing.
        if (memberOf(node) !== "env") return;

        const runtime = runtimeName(node.object);
        if (namedNonSecret(node)) return;
        if (runtime !== undefined) {
          report(node, `${runtime}.env`);
          return;
        }
        if (node.object.type === "MetaProperty" && node.object.meta.name === "import") {
          report(node, "import.meta.env");
        }
      },
    };
  },
});
