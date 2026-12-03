/**
 * `migrations-through-runner` (`DATA-03`, `DATA-04`): the schema changes only
 * through a committed SQL file the migration runner applies. The runner
 * (`applyMigrations`, `@yourfriendaaron/runtime-pg`) applies each file once
 * and refuses one that was edited, renamed or deleted after it ran
 * (`packages/runtime-pg/test/live/migrate.test.ts`); this rule keeps an app on
 * it. Reported outside tests:
 *
 * - a source file under a migrations directory: a migration is a `.sql` file;
 * - a string or template literal carrying a `CREATE`, `ALTER` or `DROP` of a
 *   table, index, schema, type, domain, view, sequence, function, procedure,
 *   trigger, policy or extension, a partition made at run time included;
 * - an import of another migration runner or a schema-sync tool, a runner
 *   built or called off any name (`new Migrator`, `knex.migrate.latest()`,
 *   `runMigrations()`), a schema builder (`<name>.schema.createTable`), and a
 *   schema sync (`synchronize: true`, `.synchronize()`, `.sync({ alter })`,
 *   `updateSchema()`).
 *
 * A statement is told from prose by what follows the object noun: a name and
 * then SQL structure (`(`, `ON`, `AS`, `ADD`, `IF EXISTS`, a schema-qualified
 * name and the like), or the text is handed to a query call or a `sql` tag.
 * Keywords match in any case and anywhere in the text, so a statement after a
 * comment or inside a `DO` body is read. A temporary table is no schema
 * change: its creation passes, and so does a statement on a table the same
 * file creates as temporary. `scratch` names the files whose statements pass,
 * each with its reason in the lint configuration: the runner's own ledger,
 * and a file that builds a scratch database.
 *
 * Not caught: a statement assembled from parts or read from a file; a bare
 * `DROP TABLE name` held in a variable before it reaches a query call;
 * `CREATE DATABASE`, a foreign table, an aggregate, a publication and
 * `SELECT … INTO`; a `.sql` file outside the migrations directory that a
 * shell command applies; a tool run from a package script (`drizzle-kit
 * push`); production code under a test directory (`src/test/`, `src/e2e/`);
 * roles and grants, which `role-split.sql` holds (`DATA-05`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { importVisitor } from "../imports.js";
import { nameOf } from "../ast.js";
import { globToRegExp } from "../paths.js";
import { cite } from "../../cite.js";
import { QNAME, tableName } from "../../sql.js";

type Options = [
  {
    migrations: string[];
    scratch: string[];
    tests?: string[];
    runners: string[];
    runnerCalls: string[];
    runnerClasses: string[];
    syncers: string[];
    syncCalls: string[];
    builders: string[];
    calls: string[];
    tags: string[];
  },
];
type MessageIds = "ddlOutsideMigrations" | "runtimePartition" | "notSql" | "foreignRunner" | "runnerCall" | "schemaBuilder" | "schemaSync";

const OBJECT = "TABLE|INDEX|SCHEMA|TYPE|DOMAIN|VIEW|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|POLICY|EXTENSION";
const MODIFIER = "OR\\s+REPLACE|UNIQUE|UNLOGGED|MATERIALIZED|RECURSIVE|CONSTRAINT|GLOBAL|LOCAL|TEMP|TEMPORARY";
const HEAD = new RegExp(`(?<![\\w.$])(CREATE|ALTER|DROP)\\s+((?:(?:${MODIFIER})\\s+)*)(${OBJECT})\\b`, "gi");
const LEAD = new RegExp(`^\\s+(?:CONCURRENTLY\\s+)?(IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(?:ONLY\\s+)?(${QNAME})?`, "i");
/** What follows the name in a statement and not in a sentence. */
const STRUCTURE = /^\s*(?:\(|(?:ON|AS|ADD|ALTER|DROP|RENAME|OWNER|USING|SET|PARTITION|ENABLE|DISABLE|ATTACH|DETACH|RETURNS|BEFORE|AFTER|INSTEAD|CASCADE|RESTRICT)\b)/i;
const ON_TABLE = new RegExp(`\\bON\\s+(?:ONLY\\s+)?(${QNAME})\\s*(\\(|USING\\b)?`, "i");
/** A word that follows the object noun in a sentence and names nothing. */
const STOPWORDS = new Set(["to", "on", "as", "for", "of", "the", "a", "an", "in", "if", "and", "or", "is", "was", "with", "from", "by", "at"]);
/** Stands where a template interpolates, and reads as part of a name. */
const HOLE = "__x__";

interface Statement {
  /** `CREATE TABLE`, as written. */
  head: string;
  /** The unqualified names the statement acts on. */
  targets: string[];
  /** SQL structure follows the name. */
  structural: boolean;
  temporary: boolean;
  partition: boolean;
}

/** Every `CREATE`, `ALTER` or `DROP` of a schema object the text opens. */
function statements(text: string): Statement[] {
  const found: Statement[] = [];
  for (const match of text.matchAll(HEAD)) {
    const object = (match[3] ?? "").toUpperCase();
    const rest = text.slice((match.index ?? 0) + match[0].length);
    const lead = LEAD.exec(rest);
    const written = lead?.[2];
    const tail = rest.slice(lead?.[0].length ?? 0);
    const on = ON_TABLE.exec(rest);
    const targets: string[] = [];
    let structural = false;
    if (written !== undefined && !STOPWORDS.has(written.toLowerCase())) {
      targets.push(tableName(written));
      structural = lead?.[1] !== undefined || /\./.test(written) || STRUCTURE.test(tail);
    } else if (object === "INDEX" && written?.toLowerCase() === "on" && on?.[2] !== undefined) {
      structural = true;
    }
    if (on?.[1] !== undefined && /^(?:INDEX|TRIGGER|POLICY)$/.test(object)) targets.push(tableName(on[1]));
    found.push({
      head: `${match[1] ?? ""} ${match[2] ?? ""}${match[3] ?? ""}`.replace(/\s+/g, " "),
      targets,
      structural,
      temporary: /\bTEMP(?:ORARY)?\b/i.test(match[2] ?? ""),
      partition: /^\s+PARTITION\s+OF\b/i.test(tail),
    });
  }
  return found;
}

export default createRule<Options, MessageIds>({
  name: "migrations-through-runner",
  meta: {
    type: "problem",
    docs: {
      description:
        "No source file is a migration, carries a schema-changing statement, reaches another migration runner or a schema builder, or syncs the schema; the runner's refusal of an edited applied migration is proved by packages/runtime-pg/test/live/migrate.test.ts.",
      enforces: ["DATA-03", "DATA-04"],
    },
    messages: {
      ddlOutsideMigrations:
        `'{{statement}}' changes the schema from source. Write it as a new SQL file in the migrations directory, which the runner applies once and never again: ${cite("DATA-03")}. A file that builds a scratch database is named in this rule's scratch option, with its reason.`,
      runtimePartition:
        `'{{statement}} … PARTITION OF' makes a partition at run time, which is a schema change with no migration file. Create the partitions ahead of need in a SQL file in the migrations directory: ${cite("DATA-03")}.`,
      notSql:
        `This file sits in a migrations directory and is not SQL. A migration is a .sql file the runner applies forward, with no up and down in code: ${cite("DATA-03")}, ${cite("DATA-04")}.`,
      foreignRunner:
        `'{{source}}' applies migrations or syncs the schema outside the runner, which alone refuses an applied migration that was edited or removed. Apply the committed SQL files with applyMigrations from @yourfriendaaron/runtime-pg: ${cite("DATA-03")}, ${cite("DATA-04")}.`,
      runnerCall:
        `'{{name}}' runs migrations outside the runner, which alone refuses an applied migration that was edited or removed. Apply the committed SQL files with applyMigrations from @yourfriendaaron/runtime-pg: ${cite("DATA-03")}, ${cite("DATA-04")}.`,
      schemaBuilder:
        `'{{name}}' changes the schema from source. Write the change as a SQL file in the migrations directory: ${cite("DATA-03")}.`,
      schemaSync:
        `'{{name}}' syncs the schema from the model with no migration file, which is for a scratch database only. Write the change as a SQL file in the migrations directory: ${cite("DATA-03")}.`,
    },
    schema: [
      {
        type: "object",
        properties: Object.fromEntries(
          ["migrations", "scratch", "tests", "runners", "runnerCalls", "runnerClasses", "syncers", "syncCalls", "builders", "calls", "tags"].map((key) => [
            key,
            { type: "array", items: { type: "string" } },
          ]),
        ),
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      migrations: ["**/migrations/**"],
      scratch: [],
      runners: [
        "drizzle-kit",
        "drizzle-kit/**",
        "drizzle-orm/*/migrator",
        "node-pg-migrate",
        "node-pg-migrate/**",
        "postgres-migrations",
        "graphile-migrate",
        "db-migrate",
        "umzug",
        "knex/lib/migrations/**",
        "@prisma/migrate",
        "@mikro-orm/migrations",
        "typeorm/migration/**",
      ],
      runnerCalls: ["runMigrations", "undoLastMigration", "migrateToLatest", "migrateUp", "migrateDown"],
      runnerClasses: ["Migrator", "Umzug", "MigrationExecutor"],
      syncers: ["sequelize", "dataSource"],
      syncCalls: ["updateSchema", "pushSchema", "refreshDatabase"],
      builders: [
        "createTable",
        "createTableIfNotExists",
        "alterTable",
        "dropTable",
        "dropTableIfExists",
        "renameTable",
        "createIndex",
        "dropIndex",
        "createSchema",
        "createSchemaIfNotExists",
        "dropSchema",
        "dropSchemaIfExists",
        "createView",
        "dropView",
        "createType",
        "dropType",
        "ensureDatabase",
      ],
      calls: ["query", "execute", "exec", "unsafe", "raw", "executeRaw", "queryRaw", "$executeRawUnsafe", "$queryRawUnsafe"],
      tags: ["sql"],
    },
  ],
  create(context, [options]) {
    if (located(context, options.tests, classifyFile(context).isTest)) return {};
    const scratch = matchesFile(context, options.scratch);
    const runners = options.runners.map(globToRegExp);

    /** The file's temporary tables, and the statements held until every one is known. */
    const temporary = new Set<string>();
    const held: { node: TSESTree.Node; statement: Statement; queried: boolean }[] = [];
    const queried = (node: TSESTree.Node): boolean => {
      const parent = node.parent;
      if (parent?.type === "TaggedTemplateExpression") return options.tags.includes(nameOf(parent.tag) ?? "");
      if (parent?.type !== "CallExpression" || !parent.arguments.includes(node as TSESTree.CallExpressionArgument)) return false;
      return options.calls.includes(nameOf(parent.callee) ?? "");
    };
    const read = (node: TSESTree.Node, text: string): void => {
      if (scratch) return;
      for (const statement of statements(text)) {
        if (statement.temporary) for (const target of statement.targets) temporary.add(target);
        else held.push({ node, statement, queried: queried(node) });
      }
    };

    const imports = importVisitor(({ source, node, typeOnly }) => {
      if (typeOnly || !runners.some((runner) => runner.test(source))) return;
      context.report({ node, messageId: "foreignRunner", data: { source } });
    }) as { CallExpression: (node: TSESTree.CallExpression) => void } & Record<string, (node: never) => void>;

    return {
      ...imports,
      Program(node: TSESTree.Program) {
        if (matchesFile(context, options.migrations)) context.report({ node, loc: { line: 1, column: 0 }, messageId: "notSql" });
      },
      "Program:exit"() {
        const reported = new Set<TSESTree.Node>();
        for (const { node, statement, queried: handed } of held) {
          if (reported.has(node) || statement.targets.some((target) => temporary.has(target))) continue;
          if (!statement.structural && !(handed && statement.targets.length > 0)) continue;
          reported.add(node);
          context.report({ node, messageId: statement.partition ? "runtimePartition" : "ddlOutsideMigrations", data: { statement: statement.head } });
        }
      },
      Literal(node: TSESTree.Literal) {
        if (typeof node.value === "string") read(node, node.value);
      },
      TemplateLiteral(node: TSESTree.TemplateLiteral) {
        read(node, node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(HOLE));
      },
      Property(node: TSESTree.Property) {
        const name =
          node.key.type === "Identifier" && !node.computed ? node.key.name
          : node.key.type === "Literal" ? String(node.key.value)
          : undefined;
        if (name !== "synchronize" || node.parent.type !== "ObjectExpression") return;
        const literal = node.value.type === "Literal" ? node.value.value : undefined;
        // A value decided at run time, beside the keys of a connection.
        const connection = node.parent.properties.some(
          (other) => other.type === "Property" && other.key.type === "Identifier" && /^(?:entities|type|migrations|host|url|database)$/.test(other.key.name),
        );
        if (literal === true || (literal !== false && node.value.type !== "FunctionExpression" && node.value.type !== "ArrowFunctionExpression" && connection)) {
          context.report({ node, messageId: "schemaSync", data: { name: context.sourceCode.getText(node) } });
        }
      },
      NewExpression(node: TSESTree.NewExpression) {
        const name = nameOf(node.callee);
        if (name !== undefined && options.runnerClasses.includes(name)) context.report({ node, messageId: "runnerCall", data: { name: `new ${name}` } });
      },
      CallExpression(node: TSESTree.CallExpression) {
        imports.CallExpression(node);
        const callee = node.callee;
        const method = nameOf(callee);
        if (method === undefined) return;
        if (options.runnerCalls.includes(method)) {
          context.report({ node, messageId: "runnerCall", data: { name: `${method}()` } });
          return;
        }
        if (options.syncCalls.includes(method)) {
          context.report({ node, messageId: "schemaSync", data: { name: `${method}()` } });
          return;
        }
        if (callee.type !== "MemberExpression") return;
        const object = callee.object;
        const owner = nameOf(object);
        if (owner === "migrate" && /^(?:latest|up|down|rollback)$/.test(method)) {
          context.report({ node, messageId: "runnerCall", data: { name: `migrate.${method}()` } });
          return;
        }
        const generator = object.type === "CallExpression" && nameOf(object.callee) === "getSchemaGenerator";
        if ((owner === "schema" || generator) && options.builders.includes(method)) {
          context.report({ node, messageId: "schemaBuilder", data: { name: `schema.${method}()` } });
          return;
        }
        const first = node.arguments[0];
        if (method === "synchronize") {
          const plain = first === undefined || (first.type === "Literal" && typeof first.value === "boolean");
          if ((plain && node.arguments.length <= 1) || (owner !== undefined && options.syncers.includes(owner))) {
            context.report({ node, messageId: "schemaSync", data: { name: `${owner ?? "…"}.synchronize()` } });
          }
          return;
        }
        if (method !== "sync") return;
        const alters =
          first?.type === "ObjectExpression" &&
          first.properties.some((property) => property.type === "Property" && property.key.type === "Identifier" && /^(?:alter|force)$/.test(property.key.name));
        if (alters || (owner !== undefined && options.syncers.includes(owner))) {
          context.report({ node, messageId: "schemaSync", data: { name: `${owner ?? "…"}.sync()` } });
        }
      },
    };
  },
});
