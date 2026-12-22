/** The security rules: `SEC-02` to `SEC-07`, `SEC-16`, `SEC-22`, `SEC-27`, `ERR-11`, `JWT-01`. The verifier-only clauses are in `verifier-only.test.ts`. */

import { readFileSync } from "node:fs";
import cookieCarriesFlags from "../../src/eslint/rules/cookie-carries-flags.js";
import noAuthMockInTest from "../../src/eslint/rules/no-auth-mock-in-test.js";
import noIdentitySdk from "../../src/eslint/rules/no-identity-sdk-outside-kernel.js";
import noUnverifiedJwt, { renamedUnverifiedJwt } from "../../src/eslint/rules/no-unverified-jwt.js";
import noMultiAlgorithm from "../../src/eslint/rules/no-multi-algorithm-validator.js";
import noRawEnv from "../../src/eslint/rules/no-raw-env.js";
import noSecretLogging, { optionalSecretLogging } from "../../src/eslint/rules/no-secret-logging.js";
import noSqlInterpolation, { nestedSqlInterpolation } from "../../src/eslint/rules/no-sql-interpolation.js";
import objectKeyFromGenerator from "../../src/eslint/rules/object-key-from-generator.js";
import noUnsanitizedHtml from "../../src/eslint/rules/no-unsanitized-html.js";
import noEmptyCatch from "../../src/eslint/rules/no-empty-catch.js";
import requireNoindex from "../../src/eslint/rules/require-noindex.js";
import { capabilityFile, jsxTester, surfaceFile, tester } from "./tester.js";

const kernelFile = "/repo/apps/kernel/src/identity/issue.ts";
const testFile = "/repo/apps/crm/test/firm.test.ts";

tester.run("no-unverified-jwt-renamed", renamedUnverifiedJwt, {
  valid: [
    { code: 'import { jwtVerify as check } from "jose"; await check(token, keys);', filename: capabilityFile },
    { code: 'import type { decodeJwt as Decode } from "jose";', filename: capabilityFile },
    { code: 'import JWT from "jsonwebtoken"; JWT.verify(token, key);', filename: capabilityFile },
    // jose decodes base64url under the same method name, and no token.
    { code: 'import * as base64url from "jose/base64url"; base64url.decode(text);', filename: capabilityFile },
    { code: "const text = new TextDecoder(); text.decode(bytes);", filename: capabilityFile },
    { code: 'import codec from "./codec.js"; codec.decode(bytes);', filename: capabilityFile },
    // A later alias is not an import binding.
    { code: 'import * as jose from "jose"; const read = jose.decodeJwt;', filename: capabilityFile },
    // `no-unverified-jwt` reports these; a finding is not reported twice.
    { code: 'import { decodeJwt } from "jose"; decodeJwt(token);', filename: capabilityFile },
    { code: 'import { decode as read } from "hono/jwt"; read(token);', filename: capabilityFile },
    { code: 'import jwt from "jsonwebtoken"; jwt.decode(token);', filename: capabilityFile },
  ],
  invalid: [
    'import { jwtDecode as decode } from "jwt-decode"; decode(token);',
    'import jwt_decode from "jwt-decode"; jwt_decode(token);',
    'import { decodeJwt as read } from "jose"; read(token);',
    'import JWT from "jsonwebtoken"; JWT.decode(token);',
    'import * as tokens from "jsonwebtoken"; tokens.decode(token);',
  ].map((code) => ({ code, filename: capabilityFile, errors: [{ messageId: "decodeWithoutVerify" as const }] })),
});

tester.run("no-unverified-jwt", noUnverifiedJwt, {
  valid: [
    "const claims = await jwtVerify(token, jwks, { algorithms: ['RS256'] });",
    // Reading the header to select a key is a step inside a verifier.
    "const header = decodeProtectedHeader(token);",
    "const parsed = JSON.parse(body);",
    // A base64 decode that is not parsed as a token payload.
    "const bytes = Buffer.from(blob, 'base64').toString();",
    // A computed key read from a VARIABLE names nothing at author time.
    "const claims = jwt[verb](token);",
    // A decode from a module that is not a token library is free to be one.
    "import { decode } from './encoding.js'; const value = decode(token);",
    // The platform's own decode is not a token library's.
    "const text = new TextDecoder().decode(bytes);",
  ],
  invalid: [
    {
      code: "const claims = decodeJwt(token);",
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "decodeJwt" } }],
    },
    {
      code: "const claims = jwt.decode(token);",
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "jwt.decode" } }],
    },
    {
      // The named import of a token library's `decode`, under whatever local name.
      code: 'import { decode } from "jsonwebtoken";\nconst claims = decode(token);',
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "decode" } }],
    },
    {
      code: 'import { decode as readClaims } from "jsonwebtoken";\nconst claims = readClaims(token);',
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "decode" } }],
    },
    {
      // The bracket spelling of the same call.
      code: "const claims = jwt[\"decode\"](token);",
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "jwt.decode" } }],
    },
    {
      // Reached through a ports container: the object is read by its last link (`deps.jwt` is `jwt`).
      code: "const claims = deps.jwt.decode(token);",
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "jwt.decode" } }],
    },
    {
      code: "const claims = svc.jose.decodeJwt(token);",
      errors: [{ messageId: "decodeWithoutVerify", data: { name: "jose.decodeJwt" } }],
    },
    {
      code: "const claims = JSON.parse(atob(token.split('.')[1]));",
      errors: [{ messageId: "handRolledDecode" }],
    },
    {
      // The common spelling; a text regex could not cross the `)` before the encoding argument.
      code: "const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());",
      errors: [{ messageId: "handRolledDecode" }],
    },
    {
      // Followed one assignment deep.
      code: "const raw = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString();\nconst claims = JSON.parse(raw);",
      errors: [{ messageId: "handRolledDecode" }],
    },
  ],
});

/**
 * `SEC-03` forbids more than one algorithm SET, not more than one entry:
 * `JWT-02`'s kernel-to-app set is RS256 or EdDSA.
 */
tester.run("no-multi-algorithm-validator", noMultiAlgorithm, {
  valid: [
    "const options = { algorithms: ['RS256'] };",
    // Two keys under one algorithm is what rotation with overlap looks like.
    "const options = { algorithms: ['RS256'], keys: [current, previous] };",
    // `JWT-02`'s kernel-to-app set, written out.
    "const options = { algorithms: ['RS256', 'EdDSA'] };",
    // Two asymmetric algorithms: neither verifies with a readable secret, so one set.
    "const options = { algorithms: ['ES256', 'PS512'] };",
    // A spread is unreadable; the rule stays quiet rather than guess.
    "const options = { algorithms: [...KERNEL_ALGORITHMS] };",
    // A lone `alg` that is not `none` is a signing choice, not an accept list.
    "const header = { alg: 'HS256' };",
  ],
  invalid: [
    {
      // Symmetric beside asymmetric: the public key passes as the HMAC secret.
      code: "const options = { algorithms: ['RS256', 'HS256'] };",
      errors: [
        { messageId: "mixedAlgorithmSets", data: { symmetric: "HS256", asymmetric: "RS256" } },
      ],
    },
    {
      // Reported once: no single entry is the error.
      code: "const options = { allowedAlgorithms: ['EdDSA', 'HS512', 'ES256'] };",
      errors: [{ messageId: "mixedAlgorithmSets" }],
    },
    {
      code: "const options = { algorithms: ['none'] };",
      errors: [{ messageId: "algorithmNone" }],
    },
    {
      // In any position, and whatever case it is written in.
      code: "const options = { algorithms: ['RS256', 'NONE'] };",
      errors: [{ messageId: "algorithmNone" }],
    },
    { code: "const header = { alg: 'none' };", errors: [{ messageId: "algorithmNone" }] },
    {
      // `as const` on the array changes no element.
      code: "const options = { algorithms: ['RS256', 'HS256'] as const };",
      errors: [{ messageId: "mixedAlgorithmSets", data: { symmetric: "HS256", asymmetric: "RS256" } }],
    },
    {
      // An unrecognized name cannot be sorted into a set, so it is reported.
      code: "const options = { algorithms: ['RS256', 'RSA-OAEP'] };",
      errors: [{ messageId: "unknownAlgorithm", data: { name: "RSA-OAEP" } }],
    },
  ],
});

tester.run("no-raw-env", noRawEnv, {
  valid: [
    { code: "const url = process.env.DATABASE_URL;", filename: "/repo/apps/crm/src/config.ts" },
    // The import is allowed in the accessor too.
    {
      code: 'import { env } from "node:process";\nexport const url = env["DATABASE_URL"];',
      filename: "/repo/apps/crm/src/config.ts",
    },
    { code: "const url = config.databaseUrl();", filename: capabilityFile },
    // Some other module's `env` export is not the process bag.
    { code: 'import { env } from "./settings.js";', filename: capabilityFile },
    // A test reads a named, non-secret variable to find what it runs against.
    { code: 'const pipeline = process.env.PIPELINE ?? "local"; const ci = process.env["CI"] === "true";', filename: "/repo/apps/crm/test/pipeline.test.ts" },
    { code: "const mode = import.meta.env.MODE;", filename: "/repo/packages/scopes/test/scopes.test.ts" },
    // The probe an adopter copies to scripts/ passes the rule where it lands.
    { code: readFileSync(new URL("../../../../templates/probe-default-routes.mjs", import.meta.url), "utf8"), filename: "/repo/scripts/probe-default-routes.mjs" },
  ],
  invalid: [
    {
      code: 'const signin = process.env.SIGNIN_PREFIX ?? "";',
      filename: "/repo/scripts/probe-default-routes.mjs",
      errors: [{ messageId: "rawEnv" }],
    },
    {
      code: "const url = process.env.DATABASE_URL;",
      filename: capabilityFile,
      errors: [{ messageId: "rawEnv", data: { expression: "process.env" } }],
    },
    {
      // The computed spelling names the same bag.
      code: 'const url = process["env"].DATABASE_URL;',
      filename: capabilityFile,
      errors: [{ messageId: "rawEnv", data: { expression: "process.env" } }],
    },
    {
      code: "const mode = import.meta.env.MODE;",
      filename: capabilityFile,
      errors: [{ messageId: "rawEnv", data: { expression: "import.meta.env" } }],
    },
    {
      // A named import creates no member expression, so it is reported at the import.
      code: 'import { env } from "node:process";\nconst url = env["DATABASE_URL"];',
      filename: capabilityFile,
      errors: [
        { messageId: "rawEnv", data: { expression: 'import { env } from "node:process"' } },
      ],
    },
    {
      // The same bag reached through a global object.
      code: 'const url = globalThis.process.env["DATABASE_URL"];',
      filename: capabilityFile,
      errors: [{ messageId: "rawEnv", data: { expression: "globalThis.process.env" } }],
    },
    // In a test, a secret-shaped name, a connection string and the whole bag stay behind the accessor.
    { code: "const secret = process.env.CLIENT_SECRET;", filename: "/repo/apps/crm/test/pipeline.test.ts", errors: [{ messageId: "rawEnv" }] },
    { code: "const url = process.env.DATABASE_URL;", filename: "/repo/apps/crm/test/pipeline.test.ts", errors: [{ messageId: "rawEnv" }] },
    { code: "const key = process.env['SIGNING_KEY'];", filename: "/repo/apps/crm/test/pipeline.test.ts", errors: [{ messageId: "rawEnv" }] },
    { code: "spawn('node', [file], { env: { ...process.env, CI: '1' } });", filename: "/repo/apps/crm/test/pipeline.test.ts", errors: [{ messageId: "rawEnv" }] },
    { code: "const value = process.env[name];", filename: "/repo/apps/crm/test/pipeline.test.ts", errors: [{ messageId: "rawEnv" }] },
  ],
});

tester.run("no-secret-logging", noSecretLogging, {
  valid: [
    // Named by its last property, so `ctx.token.jti` is allowed (`AUD-06a`).
    "logger.info({ sub: ctx.principal.sub, jti: ctx.token.jti, correlation_id });",
    "console.info('created firm', { correlation_id });",
    // Interpolating an identifier is the point of the permitted shape.
    "logger.info(`approved invoice ${ctx.principal.sub}`);",
    // A computed variable key names nothing: here `token` and `body` are an index
    // and a key. A false positive would cost an `error`, this pack's only severity.
    "for (const token of Object.keys(items)) { console.log(items[token]); }",
    "logger.info(rows[body]);",
    // A call on an object no logger built: `builder` names no logger.
    "builder.child({}).info({ token });",
  ],
  invalid: [
    {
      code: "console.log(req.headers);",
      errors: [{ messageId: "secretLogged", data: { name: "headers" } }],
    },
    {
      code: "logger.warn({ token });",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      code: "ctx.logger.error('failed', request);",
      errors: [{ messageId: "secretLogged", data: { name: "request" } }],
    },
    {
      // Interpolation, the usual debugging-line shape.
      code: "logger.info(`inbound authorization ${authorization}`);",
      errors: [{ messageId: "secretLogged", data: { name: "authorization" } }],
    },
    {
      code: "logger.info('inbound authorization ' + authorization);",
      errors: [{ messageId: "secretLogged", data: { name: "authorization" } }],
    },
    {
      // The value moved one node out of view.
      code: "logger.info(JSON.stringify(req.headers));",
      errors: [{ messageId: "secretLogged", data: { name: "headers" } }],
    },
    {
      // One object deeper than the top level.
      code: "logger.info({ context: { token } });",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      // A computed string literal is the same property as the dotted spelling.
      code: "console.log(req[\"headers\"]);",
      errors: [{ messageId: "secretLogged", data: { name: "headers" } }],
    },
    {
      // A method call reads its receiver with it; `ctx.token.jti` above still passes.
      code: "logger.info(token.slice(0, 8));",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      code: "logger.info(headers.get('authorization'));",
      errors: [{ messageId: "secretLogged", data: { name: "headers" } }],
    },
    {
      // A function handed to the logging call is walked to its body.
      code: "logger.info(rows.map((r) => r.token));",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      code: "logger.info(rows.filter(function (r) { return r.cookie; }));",
      errors: [{ messageId: "secretLogged", data: { name: "cookie" } }],
    },
    {
      // A child logger is built from what a log must not carry.
      code: "const child = logger.child({ token });",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      // A logger built at the call site logs what it is handed.
      code: "logger.child({ requestId }).info({ token });",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      code: "getLogger().warn(`token ${token}`);",
      errors: [{ messageId: "secretLogged", data: { name: "token" } }],
    },
    {
      code: "ctx.logger.with({ requestId }).error(headers);",
      errors: [{ messageId: "secretLogged", data: { name: "headers" } }],
    },
  ],
});

tester.run("no-secret-logging-optional", optionalSecretLogging, {
  valid: [
    { code: 'logger.info("signed in", { id: ctx?.token?.jti });', filename: capabilityFile },
    { code: 'logger.info("answered", { status: response?.status });', filename: capabilityFile },
    // `no-secret-logging` reports these; a finding is not reported twice.
    { code: 'logger.info("x", { h: req.headers });', filename: capabilityFile },
    { code: 'logger.info("x", { headers: req?.headers });', filename: capabilityFile },
  ],
  invalid: [
    'logger.info("x", { h: req?.headers });',
    'logger.info("x", { t: ctx.session?.token });',
    "logger.info(`signed in ${user?.password}`);",
    'logger.info("x", { t: request?.headers.get("x-key") });',
  ].map((code) => ({ code, filename: capabilityFile, errors: [{ messageId: "secretLogged" as const }] })),
});

tester.run("no-sql-interpolation-nested", nestedSqlInterpolation, {
  valid: [
    { code: 'db.query({ text: "select * from firm where id = $1", values: [id] });', filename: capabilityFile },
    { code: 'db.query(all ? "select * from firm" : "select * from firm where id = $1", values);', filename: capabilityFile },
    { code: "db.query({ text: `select * from ${assertIdentifier(table)}` });", filename: capabilityFile },
    // Only a query config carries SQL under `text`.
    { code: "tool.execute({ text: `Hello ${name}` });", filename: capabilityFile },
    // `no-sql-interpolation` reports this; a finding is not reported twice.
    { code: "db.query(`select * from firm where id = ${id}`);", filename: capabilityFile },
  ],
  invalid: [
    "db.query({ text: `select * from firm where id = ${id}`, values: [] });",
    "db.query(all ? 'select * from firm' : `select * from firm where id = ${id}`);",
    "db.query(given ?? `select * from firm where id = ${id}`);",
    "db.query({ text: all ? 'select * from firm' : 'select * from firm where id = ' + id });",
  ].map((code) => ({ code, filename: capabilityFile, errors: [{ messageId: "interpolatedSql" as const }] })),
});

tester.run("no-sql-interpolation", noSqlInterpolation, {
  valid: [
    // A tagged template parameterizes. That is the canonical safe form.
    "const rows = await db.execute(sql`select * from firms where id = ${id}`);",
    "const rows = await client.query('select * from firms where id = $1', [id]);",
    // `String.raw` reads as the opt-out name `raw` but reaches no database.
    "const pattern = new RegExp(String.raw`\\d+${suffix}`);",
    "const escaped = String.raw({ raw: ['a', 'b'] }, `${value}`);",
    // Inside a query call, `String.raw` is the query: a template with no hole
    // builds a literal.
    "await client.query(String.raw`select 1`);",
    // A computed key read from a variable names no call at author time.
    "const rows = await client[verb](`select * from firms where id = ${id}`);",
    // An identifier cannot be a parameter: a validated-identifier helper admits it (`ARCH-06`).
    "await client.query(`set local role ${assertIdentifier(role)}`);",
    "const table = assertTableName(config.table); function read(client) { return client.query(`select * from ${table}`); }",
    "const table = assertTableName(name); await client.query(`delete from ${table} where ${assertIdentifier(column)} = $1`, [id]);",
    // A `+` of string literals alone builds a literal.
    "await client.query('select 1' + ' as one');",
    // A validated value is admitted as a part of a `+` too, so DDL split across lines reads as one statement.
    "await client.query('select * from ' + assertTableName(name));",
    "const table = assertTableName(name); await client.query(`create table if not exists ${table} ` + `partition of app.audit_log`);",
    "await client.query('alter table ' + assertTableName(name) + ' owner to ' + assertIdentifier(owner));",
    // A parameter every caller in the file validates: the name checked in one function and handed to another.
    "async function provision(client, database) { await client.query(`create database ${database}`); } export async function provisionKernelDatabase(client, name) { await provision(client, assertIdentifier(name)); }",
    "const provision = async (client, owner) => client.query(`alter database app owner to ${owner}`); export async function run(client, name) { const owner = assertIdentifier(name); await provision(client, owner); await provision(client, 'app_owner'); }",
    // node-postgres quotes an identifier itself.
    "await client.query(`drop database if exists ${client.escapeIdentifier(name)}`);",
    "const quoted = escapeIdentifier(name); await client.query(`drop database ${quoted}`);",
    // A live test creates its own roles from names and passwords it generated (`trustedPaths`).
    {
      code: "await superuser.query(`create role ${login} login password '${password}'`);",
      filename: "/repo/apps/crm/test/live/roles.test.ts",
    },
    {
      code: "await superuser.query(`create database ${name} ` + `template ${template}`);",
      filename: "/repo/packages/runtime-pg/test/live/clone.test.ts",
    },
  ],
  invalid: [
    {
      // A `let` can be rebound after the check.
      code: "let table = assertTableName(name); await client.query(`select * from ${table}`);",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      code: "const table = pickTable(name); await client.query(`select * from ${table}`);",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // One caller passes a raw value, so the parameter is not validated.
      code: "async function provision(client, database) { await client.query(`create database ${database}`); } async function run(client, name) { await provision(client, assertIdentifier(name)); await provision(client, name); }",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // An exported function has callers the file cannot see.
      code: "export async function provision(client, database) { await client.query(`create database ${database}`); } async function run(client, name) { await provision(client, assertIdentifier(name)); }",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // A function handed on is called where the rule cannot read.
      code: "async function provision(client, database) { await client.query(`create database ${database}`); } hooks.push(provision); await provision(client, assertIdentifier(name));",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // The nearest binding is the parameter, which nothing validated.
      code: "const table = assertTableName(name); function read(client, table) { return client.query(`select * from ${table}`); }",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      code: "const table = assertTableName(name); await client.query(`select * from ${table} where id = ${id}`);",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // One unvalidated part of a `+` is raw interpolation, whatever the others are.
      code: "const table = assertTableName(name); await client.query(`create table ${table} ` + `for values from ('${from}')`);",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      code: "await client.query('alter table ' + assertTableName(name) + ' owner to ' + owner);",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // Outside a live test the same role creation is raw interpolation.
      code: "await superuser.query(`create role ${login} login password '${password}'`);",
      filename: "/repo/apps/crm/test/roles.test.ts",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      code: "await superuser.query(`create role ${login} login password '${password}'`);",
      filename: "/repo/apps/crm/src/db/roles.ts",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // A live test's opt-out tags and joins are still read.
      code: "const clause = sql.raw`order by ${column}`; await db.execute(['select', column].join(' '));",
      filename: "/repo/apps/crm/test/live/order.test.ts",
      errors: [
        { messageId: "interpolatedSql", data: { name: "raw" } },
        { messageId: "interpolatedSql", data: { name: "execute" } },
      ],
    },
    {
      // The option replaces the default paths.
      code: "await superuser.query(`create role ${login}`);",
      filename: "/repo/apps/crm/test/live/roles.test.ts",
      options: [{ calls: ["query"], unsafe: [], identifiers: [], trustedPaths: [] }],
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      code: "const { table } = assertTables(names); await client.query(`select * from ${names.table} join ${table}`);",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // The option replaces the default list.
      code: "await client.query(`select * from ${assertTableName(name)}`);",
      options: [{ calls: ["query"], unsafe: [], identifiers: [], trustedPaths: ["**/test/live/**"] }],
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      code: "const clause = sql.unsafe`order by ${assertIdentifier(column)}`;",
      errors: [{ messageId: "interpolatedSql", data: { name: "unsafe" } }],
    },
    {
      code: "const rows = await db.execute(`select * from firms where id = '${id}'`);",
      errors: [{ messageId: "interpolatedSql", data: { name: "execute" } }],
    },
    {
      code: "const rows = await client.query('select * from firms where id = ' + id);",
      errors: [{ messageId: "interpolatedSql" }],
    },
    {
      // Two non-literal parts: neither side is a literal the rule can read.
      code: "const rows = await db.execute(prefix + suffix);",
      errors: [{ messageId: "interpolatedSql", data: { name: "execute" } }],
    },
    {
      code: "const rows = await db.execute('select '.concat(table));",
      errors: [{ messageId: "interpolatedSql", data: { name: "execute" } }],
    },
    {
      code: "const rows = await db.execute(['select * from ', table].join(' '));",
      errors: [{ messageId: "interpolatedSql", data: { name: "execute" } }],
    },
    {
      code: "const clause = sql.raw`order by ${column}`;",
      errors: [{ messageId: "interpolatedSql", data: { name: "raw" } }],
    },
    {
      // The bracket spelling of the same call.
      code: "const rows = await client[\"query\"](`select * from firms where id = '${id}'`);",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // The exclusion is the `String` global; a local named `String` is a caller's object.
      code: "const String = db; const rows = String.raw`select * from firms where id = ${id}`;",
      errors: [{ messageId: "interpolatedSql", data: { name: "raw" } }],
    },
    {
      // The object is not the identifier `String`.
      code: "const rows = await db.String.raw`select * from firms where id = ${id}`;",
      errors: [{ messageId: "interpolatedSql", data: { name: "raw" } }],
    },
    {
      // Inside a query call, global `String.raw` is the query itself.
      code: "const rows = await db.query(String.raw`select * from firms where id = ${id}`);",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      code: "const rows = await db.query(String.raw({ raw: ['select * from firms where id = ', ''] }, id));",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // A cast changes no value.
      code: "const rows = await client.query(`select * from firms where id = '${id}'` as string);",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // Nor does `satisfies`.
      code: "const rows = await client.query((`select * from firms where id = '${id}'`) satisfies string);",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // A method on the built string is the built string.
      code: "const rows = await client.query(`select * from firms where id = '${id}'`.trim());",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // `String(...)` of the built string is the built string.
      code: "const rows = await client.query(String(`select * from firms where id = '${id}'`));",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      // So is a chain of methods on it.
      code: "const rows = await client.query(`select * from firms where id = '${id}'`.trim().toUpperCase());",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      code: "const rows = await client.query(('select * from firms where id = ' + id).replace(/x/, '').trim());",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
    {
      code: "const rows = await client.query(String(`select * from firms where id = '${id}'`.trim()));",
      errors: [{ messageId: "interpolatedSql", data: { name: "query" } }],
    },
  ],
});

tester.run("no-unsanitized-html", noUnsanitizedHtml, {
  valid: [
    "element.innerHTML = '<hr>';",
    // A literal through the computed spelling is still a literal.
    "element['innerHTML'] = '<hr>';",
    "element.textContent = body;",
    "element.srcdoc = '<hr>';",
    "element.setHTMLUnsafe('<hr>');",
    "Document.parseHTMLUnsafe('<hr>');",
    "range.createContextualFragment('<hr>');",
    "parser.parseFromString('<hr>', 'text/html');",
    "document.write('<hr>');",
    "document.writeln('<p>done</p>');",
    "window.document.write('<hr>');",
    "x.setAttribute('srcdoc', '<p>hi</p>');",
    "x.setAttributeNS(ns, 'srcdoc', '<p>hi</p>');",
    // Any other attribute is not markup.
    "x.setAttribute('title', value);",
    // A `srcDoc` key the file states, and a destructured prop, are no sink.
    "createElement('iframe', { srcDoc: '<p>hi</p>' });",
    "const { dangerouslySetInnerHTML } = props;",
    "Object.assign(element, { innerHTML: '<hr>', title: body });",
    "Reflect.set(element, 'textContent', body);",
    // A fresh literal is no element, whatever is copied onto it.
    "const merged = Object.assign({}, defaults, overrides);",
    "const { assign } = Object;\nassign({}, defaults);",
    // A const bound to another name is no sink.
    "const key = 'title';\nReflect.set(element, key, body);",
  ],
  invalid: [
    { code: "element.innerHTML = body;", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    {
      // The computed sink is the same assignment as the property form.
      code: "element['innerHTML'] = markup;",
      errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }],
    },
    {
      code: "node.insertAdjacentHTML('beforeend', emailBody);",
      errors: [{ messageId: "rawHtml", data: { sink: "insertAdjacentHTML" } }],
    },
    {
      code: "node['insertAdjacentHTML']('beforeend', emailBody);",
      errors: [{ messageId: "rawHtml", data: { sink: "insertAdjacentHTML" } }],
    },
    {
      code: "document.write(userBio);",
      errors: [{ messageId: "rawHtml", data: { sink: "write" } }],
    },
    {
      code: "document.writeln(`hello ${name}`);",
      errors: [{ messageId: "rawHtml", data: { sink: "writeln" } }],
    },
    {
      code: "element.srcdoc = markup;",
      errors: [{ messageId: "rawHtml", data: { sink: "srcdoc" } }],
    },
    {
      code: "element.setHTMLUnsafe(markup);",
      errors: [{ messageId: "rawHtml", data: { sink: "setHTMLUnsafe" } }],
    },
    {
      code: "Document.parseHTMLUnsafe(markup);",
      errors: [{ messageId: "rawHtml", data: { sink: "parseHTMLUnsafe" } }],
    },
    {
      code: "range.createContextualFragment(markup);",
      errors: [{ messageId: "rawHtml", data: { sink: "createContextualFragment" } }],
    },
    {
      code: "parser.parseFromString(markup, 'text/html');",
      errors: [{ messageId: "rawHtml", data: { sink: "parseFromString" } }],
    },
    {
      // A document reached through a global object is the same document.
      code: "window.document.write(userBio);",
      errors: [{ messageId: "rawHtml", data: { sink: "write" } }],
    },
    {
      code: "globalThis.document.writeln(userBio);",
      errors: [{ messageId: "rawHtml", data: { sink: "writeln" } }],
    },
    {
      // The attribute spelling of `srcdoc` parses the same markup.
      code: "x.setAttribute('srcdoc', markup);",
      errors: [{ messageId: "rawHtml", data: { sink: "srcdoc" } }],
    },
    {
      // Its name is read case-insensitively, after the namespace argument.
      code: "x.setAttributeNS(ns, 'srcDoc', markup);",
      errors: [{ messageId: "rawHtml", data: { sink: "srcdoc" } }],
    },
    {
      // The props object of `createElement` and the automatic runtime's `jsx` is the attribute.
      code: "React.createElement('div', { dangerouslySetInnerHTML: { __html: body } });",
      errors: [{ messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } }],
    },
    {
      code: "jsx('div', { ['dangerouslySetInnerHTML']: { __html: body } });",
      errors: [{ messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } }],
    },
    {
      code: "createElement('iframe', { 'srcDoc': markup });",
      errors: [{ messageId: "rawHtml", data: { sink: "srcDoc" } }],
    },
    // `srcdoc` in any case, assigned or as a key.
    { code: "frame.srcDoc = markup;", errors: [{ messageId: "rawHtml", data: { sink: "srcDoc" } }] },
    { code: "createElement('iframe', { SRCDOC: markup });", errors: [{ messageId: "rawHtml", data: { sink: "SRCDOC" } }] },
    // `Object.assign` and `Reflect.set` write the property as an assignment does.
    { code: "Object.assign(element, { innerHTML: body });", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    {
      code: "Object.assign(element, style, { ['outerHTML']: body });",
      errors: [{ messageId: "unreadSource" }, { messageId: "rawHtml", data: { sink: "outerHTML" } }],
    },
    { code: "Object.assign(frame, { srcdoc: body });", errors: [{ messageId: "rawHtml", data: { sink: "srcdoc" } }] },
    { code: "Reflect.set(element, 'innerHTML', body);", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    { code: "Reflect.set(frame, 'srcDoc', body);", errors: [{ messageId: "rawHtml", data: { sink: "srcDoc" } }] },
    // A sink key in any object literal: it may be copied onto an element by a call the rule does not see.
    { code: "const props = { innerHTML: body };", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    { code: "apply(element, { outerHTML });", errors: [{ messageId: "rawHtml", data: { sink: "outerHTML" } }] },
    // An `Object.assign` source the rule cannot read: no object literal, a spread, an unnamed key.
    { code: "Object.assign(element, props);", errors: [{ messageId: "unreadSource" }] },
    { code: "Object.assign(element, { ...props });", errors: [{ messageId: "unreadSource" }] },
    { code: "Object.assign(element, { [key]: body });", errors: [{ messageId: "unreadSource" }] },
    // A const bound to the sink's name is the name.
    { code: "const key = 'innerHTML';\nReflect.set(element, key, body);", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    { code: "const key = `outerHTML`;\nelement[key] = body;", errors: [{ messageId: "rawHtml", data: { sink: "outerHTML" } }] },
    { code: "const key = 'innerHTML';\nObject.assign(element, { [key]: body });", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    { code: "const name = 'srcdoc';\nframe.setAttribute(name, body);", errors: [{ messageId: "rawHtml", data: { sink: "srcdoc" } }] },
    // `Object` and `Reflect` through a global object, or taken from them into a const.
    { code: "globalThis.Reflect.set(element, 'innerHTML', body);", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
    { code: "window.Object.assign(element, props);", errors: [{ messageId: "unreadSource" }] },
    { code: "const { assign } = Object;\nassign(element, props);", errors: [{ messageId: "unreadSource" }] },
    { code: "const { set: put } = Reflect;\nput(element, 'outerHTML', body);", errors: [{ messageId: "rawHtml", data: { sink: "outerHTML" } }] },
    { code: "const write = Reflect.set;\nwrite(element, 'innerHTML', body);", errors: [{ messageId: "rawHtml", data: { sink: "innerHTML" } }] },
  ],
});

jsxTester.run("no-unsanitized-html (jsx)", noUnsanitizedHtml, {
  valid: [
    { code: "const view = <div>{body}</div>;", filename: "/repo/apps/crm/ui/note.tsx" },
    // A `srcDoc` the file states is the same decision as a literal `srcdoc`.
    { code: 'const view = <iframe srcDoc="<p>hi</p>" />;', filename: "/repo/apps/crm/ui/note.tsx" },
    { code: 'const view = <iframe srcDoc={"<p>hi</p>"} />;', filename: "/repo/apps/crm/ui/note.tsx" },
  ],
  invalid: [
    {
      code: "const view = <iframe srcDoc={body} />;",
      filename: "/repo/apps/crm/ui/note.tsx",
      errors: [{ messageId: "rawHtml", data: { sink: "srcDoc" } }],
    },
    {
      code: "const view = <div dangerouslySetInnerHTML={{ __html: body }} />;",
      filename: "/repo/apps/crm/ui/note.tsx",
      errors: [{ messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } }],
    },
    {
      // A literal IS reported: the safer posture, since writing the attribute is the decision.
      code: 'const view = <div dangerouslySetInnerHTML={{ __html: "<hr>" }} />;',
      filename: "/repo/apps/crm/ui/note.tsx",
      errors: [{ messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } }],
    },
    {
      // Spread props carry the attribute without naming it on the element.
      code: "const props = { dangerouslySetInnerHTML: { __html: body } };\nconst view = <div {...props} />;",
      filename: "/repo/apps/crm/ui/note.tsx",
      errors: [{ messageId: "rawHtml", data: { sink: "dangerouslySetInnerHTML" } }],
    },
    {
      code: "const view = <iframe srcdoc={body} />;",
      filename: "/repo/apps/crm/ui/note.tsx",
      errors: [{ messageId: "rawHtml", data: { sink: "srcdoc" } }],
    },
    {
      code: "const view = <iframe {...{ srcDoc: body }} />;",
      filename: "/repo/apps/crm/ui/note.tsx",
      errors: [{ messageId: "rawHtml", data: { sink: "srcDoc" } }],
    },
  ],
});

tester.run("no-empty-catch", noEmptyCatch, {
  valid: [
    "try { a(); } catch (error) { throw new DomainError('failed', { cause: error }); }",
    "try { a(); } catch (error) { logger.warn(error); return fallback; }",
  ],
  invalid: [
    { code: "try { a(); } catch (error) {}", errors: [{ messageId: "emptyCatch" }] },
    {
      code: "try { a(); } catch (error) { console.error(error); }",
      errors: [{ messageId: "logOnlyCatch" }],
    },
    {
      // A comment is not a statement: the stricter reading of `ERR-11`.
      code: "try { a(); } catch { /* expected */ }",
      errors: [{ messageId: "emptyCatch" }],
    },
    {
      // Voiding or naming the error handles nothing.
      code: "try { a(); } catch (error) { void error; }",
      errors: [{ messageId: "emptyCatch" }],
    },
    {
      code: "try { a(); } catch (error) { error; }",
      errors: [{ messageId: "emptyCatch" }],
    },
  ],
});

const metaLayout = (meta: string): string => `export default () => <html><head>${meta}</head></html>;`;
jsxTester.run("require-noindex over a meta element", requireNoindex, {
  valid: [
    { code: metaLayout('<meta name="robots" content="noindex, nofollow" />'), filename: "/repo/apps/crm/ui/app/layout.tsx" },
    { code: metaLayout('<meta name={"robots"} content={"noindex"} />'), filename: "/repo/apps/crm/ui/app/layout.tsx" },
  ],
  invalid: [
    '<meta name="robots" content="index, follow" />',
    '<meta name="description" content="noindex" />',
    '<meta name="googlebot" content="noindex" />',
    '<meta name="robots" content={directive} />',
  ].map((meta) => ({ code: metaLayout(meta), filename: "/repo/apps/crm/ui/app/layout.tsx", errors: [{ messageId: "missingNoindex" as const }] })),
});

/** RuleTester only: every layout glob is `.tsx`, and this repository lints none. */
tester.run("require-noindex", requireNoindex, {
  valid: [
    {
      code: "export const metadata = { robots: 'noindex, nofollow' };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
    },
    // Not a layout, and not a robots directive.
    { code: "const sort = 'index';", filename: capabilityFile },
    // The framework's documented object form resolving to `noindex`.
    {
      code: "export const metadata = { robots: { index: false, follow: false } };",
      filename: capabilityFile,
    },
    // In a root layout the object form satisfies the directive; reporting the
    // framework's own spelling would teach authors to switch the rule off.
    {
      code: "export const metadata = { robots: { index: false, follow: false } };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
    },
    // The quoted key is the same declaration.
    {
      code: "export const metadata = { robots: { 'index': false } };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
    },
    // The meta-tag shape carries the object form too.
    {
      code: "export const meta = [{ name: 'robots', content: { index: false } }];",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
    },
    {
      code: "export const metadata = { robots: { index: false } as const };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
    },
    // No `index` key emits no directive either way.
    { code: "export const metadata = { robots: { nocache: true } };", filename: capabilityFile },
  ],
  invalid: [
    {
      code: "export const metadata = { title: 'CRM' };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
      errors: [{ messageId: "missingNoindex" }],
    },
    {
      // The word in a comment states nothing; only a robots property does.
      code: "export const metadata = { title: 'CRM' }; // noindex, nofollow",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
      errors: [{ messageId: "missingNoindex" }],
    },
    {
      code: "export const metadata = { robots: 'index, follow' };",
      filename: capabilityFile,
      errors: [{ messageId: "indexable", data: { value: "index, follow" } }],
    },
    {
      // `{ index: true }` resolves to `index`.
      code: "export const metadata = { robots: { index: true, follow: true } };",
      filename: capabilityFile,
      errors: [{ messageId: "indexable" }],
    },
    {
      // A nested crawler object renders its own meta tag: a second directive.
      code: "export const metadata = { robots: { index: false, googleBot: { index: true } } };",
      filename: capabilityFile,
      errors: [{ messageId: "indexable" }],
    },
    {
      // An indexable directive AND a layout with no noindex: both messages land.
      code: "export const metadata = { robots: { index: true } };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
      // Ordered by position: `missingNoindex` reports on the Program node.
      errors: [{ messageId: "missingNoindex" }, { messageId: "indexable" }],
    },
    {
      // No `index` key declares nothing, so the layout still has no directive.
      code: "export const metadata = { robots: { follow: false } };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
      errors: [{ messageId: "missingNoindex" }],
    },
    {
      // A crawler-specific `index: false` leaves the page-level directive absent (deliberately narrow).
      code: "export const metadata = { robots: { googleBot: { index: false } } };",
      filename: "/repo/apps/crm/ui/app/layout.tsx",
      errors: [{ messageId: "missingNoindex" }],
    },
  ],
});

tester.run("no-identity-sdk-outside-kernel", noIdentitySdk, {
  valid: [
    // The kernel is the one issuer and the one client of the provider.
    { code: 'import { SignJWT } from "jose";', filename: kernelFile },
    { code: 'import { ConfidentialClientApplication } from "@azure/msal-node";', filename: kernelFile },
    // A test and a connector may verify with a token library; shipping source is `verifier-only.test.ts`.
    { code: 'import { createRemoteJWKSet, jwtVerify } from "jose";', filename: testFile },
    { code: 'import { verify } from "jsonwebtoken";', filename: "/repo/apps/crm/src/connectors/sales/vendor.ts" },
    // A type carries no signer.
    { code: 'import type { SignJWT } from "jose";', filename: capabilityFile },
    { code: 'import { type KeyLike, jwtVerify } from "jose";', filename: testFile },
    // A package is not an app: the development stack's stand-in provider signs.
    { code: 'import { SignJWT } from "jose";', filename: "/repo/packages/dev-stack/src/surfaces/stand-in-identity-provider.ts" },
    // A local module whose name is a provider's.
    { code: 'import { stamp } from "./passport";', filename: capabilityFile },
    // Deep under a local directory of that name, still relative: not the package.
    { code: 'import { stamp } from "./lib/passport";', filename: capabilityFile },
    // A vendor's own OAuth flow lives in the domain's connector (`CONN-02`).
    { code: 'import * as oauth from "oauth4webapi";', filename: "/repo/apps/crm/src/connectors/sales/vendor.ts" },
    { code: 'import { OAuth2Client } from "google-auth-library";', filename: "/repo/apps/crm/src/connectors/calendar/google.ts" },
    // An app test takes its tokens from the runtime's minter.
    { code: 'import { createTestTokens } from "@yourfriendaaron/capability/testing";', filename: testFile },
    { code: 'import { verify } from "hono/jwt";', filename: testFile },
  ],
  invalid: [
    {
      code: 'import { SignJWT, jwtVerify } from "jose";',
      filename: capabilityFile,
      errors: [
        { messageId: "verifierOutsideLibrary", data: { source: "jose", names: "jwtVerify" } },
        { messageId: "signerOutsideKernel", data: { source: "jose", names: "SignJWT" } },
      ],
    },
    {
      code: 'import jwt from "jsonwebtoken";',
      filename: capabilityFile,
      errors: [{ messageId: "signerOutsideKernel", data: { source: "jsonwebtoken", names: "the whole module" } }],
    },
    {
      code: 'import * as jose from "jose";',
      filename: surfaceFile,
      errors: [{ messageId: "signerOutsideKernel" }],
    },
    {
      code: 'const { SignJWT } = await import("jose");',
      filename: capabilityFile,
      errors: [{ messageId: "signerOutsideKernel" }],
    },
    {
      code: 'export { generateKeyPair } from "jose";',
      filename: capabilityFile,
      errors: [{ messageId: "signerOutsideKernel", data: { source: "jose", names: "generateKeyPair" } }],
    },
    {
      // An app test mints its principal from the runtime's ./testing subpath.
      code: 'import { SignJWT } from "jose";',
      filename: testFile,
      errors: [{ messageId: "signerOutsideKernel" }],
    },
    {
      code: 'import { sign } from "hono/jwt";',
      filename: surfaceFile,
      errors: [{ messageId: "signerOutsideKernel", data: { source: "hono/jwt", names: "sign" } }],
    },
    {
      code: 'import { Jwt } from "hono/utils/jwt";',
      filename: surfaceFile,
      errors: [{ messageId: "signerOutsideKernel" }],
    },
    {
      code: 'import { sign } from "hono/utils/jwt/jwt";',
      filename: surfaceFile,
      errors: [{ messageId: "signerOutsideKernel" }],
    },
    { code: 'import fastifyJwt from "@fastify/jwt";', filename: surfaceFile, errors: [{ messageId: "signerOutsideKernel" }] },
    { code: 'import jws from "jws";', filename: capabilityFile, errors: [{ messageId: "signerOutsideKernel" }] },
    {
      code: 'import jwt from "@tsndr/cloudflare-worker-jwt";',
      filename: capabilityFile,
      errors: [{ messageId: "signerOutsideKernel" }],
    },
    {
      code: 'import * as client from "openid-client";',
      filename: surfaceFile,
      errors: [{ messageId: "oauthClientOutsideConnector", data: { source: "openid-client" } }],
    },
    { code: 'import { Google } from "arctic";', filename: capabilityFile, errors: [{ messageId: "oauthClientOutsideConnector" }] },
    {
      // The library's documented per-provider import.
      code: 'import { Google } from "arctic/providers/google";',
      filename: capabilityFile,
      errors: [{ messageId: "oauthClientOutsideConnector", data: { source: "arctic/providers/google" } }],
    },
    { code: 'import * as oauth from "oauth4webapi";', filename: capabilityFile, errors: [{ messageId: "oauthClientOutsideConnector" }] },
    {
      code: 'import { OAuth2Client } from "google-auth-library";',
      filename: testFile,
      errors: [{ messageId: "oauthClientOutsideConnector" }],
    },
    {
      code: 'import { ConfidentialClientApplication } from "@azure/msal-node";',
      filename: capabilityFile,
      errors: [{ messageId: "providerOutsideKernel", data: { source: "@azure/msal-node" } }],
    },
    {
      // A provider's documented subpath form.
      code: 'import { createAuthClient } from "better-auth/react";',
      filename: capabilityFile,
      errors: [{ messageId: "providerOutsideKernel", data: { source: "better-auth/react" } }],
    },
    {
      code: 'import NextAuth from "next-auth";',
      filename: surfaceFile,
      errors: [{ messageId: "providerOutsideKernel" }],
    },
    {
      code: 'import { Issuer } from "@acme/sso";',
      filename: "/repo/apps/identity/src/issue.ts",
      options: [{ kernel: ["**/apps/gate/**"], providers: ["@acme/sso"], tokenLibraries: [], signers: [], oauthClients: [], connectors: [] }],
      errors: [{ messageId: "providerOutsideKernel" }],
    },
  ],
});

tester.run("cookie-carries-flags", cookieCarriesFlags, {
  valid: [
    { code: "res.cookie('session', id, { httpOnly: true, secure: true, sameSite: 'strict' });", filename: surfaceFile },
    { code: "setCookie(c, 'session', id, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });", filename: surfaceFile },
    { code: "cookies().set({ name: 'session', value: id, httpOnly: true, secure: true, sameSite: 'strict' });", filename: surfaceFile },
    { code: "headers.append('Set-Cookie', `session=${id}; Path=/; HttpOnly; Secure; SameSite=Strict`);", filename: surfaceFile },
    { code: "return new Response(null, { headers: { 'Set-Cookie': 'session=; Max-Age=0; HttpOnly; Secure; SameSite=Lax' } });", filename: surfaceFile },
    { code: "setCookie(c, 'session', id, { httpOnly: true, secure: true, sameSite: 'lax' as const });", filename: surfaceFile },
    // Built elsewhere: the rule cannot see through.
    { code: "res.cookie('session', id, sessionCookieOptions);", filename: surfaceFile },
    { code: "res.cookie('session', id, { ...sessionCookieOptions });", filename: surfaceFile },
    { code: "headers.set('Set-Cookie', serialize(session));", filename: surfaceFile },
    { code: "await setSignedCookie(c, 'session', id, secret, { httpOnly: true, secure: true, sameSite: 'Strict' });", filename: surfaceFile },
    { code: "await setSignedCookie(c, 'session', id, secret, sessionCookieOptions);", filename: surfaceFile },
    { code: "res.setHeader('Set-Cookie', cookie.serialize('s', id, { httpOnly: true, secure: true, sameSite: 'lax' }));", filename: surfaceFile },
    { code: "res.setHeader('Set-Cookie', cookie.serialize('s', id, sessionCookieOptions));", filename: surfaceFile },
    // A cookie object in a variable, and a local wrapper of a setter's name.
    { code: "cookies().set(cookieObject);", filename: surfaceFile },
    { code: "setCookie(res, token);", filename: surfaceFile },
    // Not a cookie.
    { code: "payload.serialize('s', id);", filename: surfaceFile },
    { code: "headers.set('Cache-Control', 'no-store');", filename: surfaceFile },
    { code: "seen.set('session', id);", filename: surfaceFile },
  ],
  invalid: [
    {
      code: "res.cookie('session', id);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.cookie('session', id, undefined);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.cookie('session', id, void 0);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.cookie('session', id, null as CookieOptions);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.cookie('session', id, null);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "setCookie(c, 'session', id, undefined);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.cookie('session', id, { httpOnly: true, sameSite: 'strict' });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "secure" } }],
    },
    {
      // A flag that is not the literal `true` is one the environment decides.
      code: "setCookie(c, 'session', id, { httpOnly: true, secure: isProduction, sameSite: 'strict' });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "secure" } }],
    },
    {
      code: "reply.setCookie('session', id, { httpOnly: true, secure: true, sameSite: 'none' });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "sameSite" } }],
    },
    {
      // A value the rule cannot read (`undefined`, a template, an identifier) is
      // one the environment decides, as `none` is.
      code: "res.cookie('session', id, { httpOnly: true, secure: true, sameSite: undefined });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "sameSite" } }],
    },
    {
      code: "res.cookie('session', id, { httpOnly: true, secure: true, sameSite: 'none' as const });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "sameSite" } }],
    },
    {
      code: "res.cookie('session', id, { httpOnly: true, secure: true, sameSite: `none` });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "sameSite" } }],
    },
    {
      code: "res.cookie('session', id, { httpOnly: true, secure: true, sameSite: stance });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "sameSite" } }],
    },
    {
      code: "cookies().set('session', id);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags" }],
    },
    {
      code: "ctx.cookies.set('session', id, { httpOnly: false, secure: true, sameSite: 'lax' });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly" } }],
    },
    {
      code: "res.setHeader('Set-Cookie', `session=${id}; Path=/; Secure`);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "HttpOnly, SameSite" } }],
    },
    {
      code: "return new Response(null, { headers: { 'set-cookie': 'session=abc; HttpOnly; Secure; SameSite=None' } });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "SameSite" } }],
    },
    {
      // A cast changes no value.
      code: "return new Response(null, { headers: { 'set-cookie': ('session=abc; HttpOnly; Secure; SameSite=None' as string) } });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "SameSite" } }],
    },
    {
      code: "return new Response(null, { headers: { 'set-cookie': (['session=abc; HttpOnly; Secure; SameSite=None'] as const) } });",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "SameSite" } }],
    },
    {
      // The fourth argument is the signing secret, not the options.
      code: "await setSignedCookie(c, 'session', id, secret);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "setCookie(c, 'session', id);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.setHeader('Set-Cookie', cookie.serialize('s', id, { httpOnly: false }));",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags", data: { missing: "httpOnly, secure, sameSite" } }],
    },
    {
      code: "res.setHeader('Set-Cookie', [serialize('s', id)]);",
      filename: surfaceFile,
      errors: [{ messageId: "missingFlags" }],
    },
    {
      code: "session.write('sid', id);",
      filename: surfaceFile,
      options: [{ functions: {}, methods: { write: 2 }, jars: [] }],
      errors: [{ messageId: "missingFlags" }],
    },
  ],
});

tester.run("no-auth-mock-in-test", noAuthMockInTest, {
  valid: [
    { code: "const tokens = await createTestTokens();", filename: testFile },
    { code: "vi.mock('../src/connectors/calendar/client.js');", filename: testFile },
    { code: "vi.spyOn(Date, 'now').mockReturnValue(0);", filename: testFile },
    { code: "vi.stubEnv('LOG_LEVEL', 'silent');", filename: testFile },
    { code: "const options = { skipAuth: false, skipAuthors: true, auth: true, requireAuth: true };", filename: testFile },
    // A switch is read in a test, setup or mock file only.
    { code: "const options = { skipAuth: true, auth: false };", filename: capabilityFile },
    // A key that names the case under test, not a switch.
    { code: "const cases = { noAuth: new Request(url), auth: headers };", filename: testFile },
    { code: "vi.stubEnv('AUTH_ENABLED', 'true'); process.env.AUTH_REQUIRED = '1';", filename: testFile },
    // The kernel's own identity domain: its test stands in for the provider.
    { code: "vi.mock('../src/identity/idp-client.js');", filename: "/repo/apps/kernel/test/sign-in.test.ts" },
    // Domains that only share a word with authentication.
    { code: "vi.mock('../src/domain/session/booking.js');", filename: testFile },
    { code: "vi.mock('../src/authz/visibility.js');", filename: testFile },
    // Another domain's verb of the same name.
    { code: "vi.spyOn(paymentGateway, 'authorize').mockResolvedValue(receipt);", filename: testFile },
    // A spy that only observes leaves the real verifier running.
    { code: "const seen = vi.spyOn(verifier, 'verify'); expect(seen).toHaveBeenCalledOnce();", filename: testFile },
    { code: "vi.spyOn(verifier, 'verify').mockClear();", filename: testFile },
    { code: "vi.mock('@yourfriendaaron/capability/testing');", filename: testFile },
    // A local object's method is the file's own fixture, not production's verifier.
    { code: "const gate = { verify }; gate.verify = fake; Object.defineProperty(gate, 'requireAuth', { value: false });", filename: testFile },
  ],
  invalid: [
    {
      code: "vi.mock('../src/auth/verify.js', () => ({ verify: () => principal }));",
      filename: testFile,
      errors: [{ messageId: "authModuleMocked", data: { name: "../src/auth/verify.js" } }],
    },
    {
      code: "jest.mock('jose');",
      filename: testFile,
      errors: [{ messageId: "authModuleMocked", data: { name: "jose" } }],
    },
    {
      code: "vi.doMock(import('../src/auth.js'), () => ({}));",
      filename: "/repo/apps/crm/src/firm.spec.ts",
      errors: [{ messageId: "authModuleMocked" }],
    },
    {
      code: "vi.mock('@yourfriendaaron/capability');",
      filename: testFile,
      errors: [{ messageId: "authModuleMocked", data: { name: "@yourfriendaaron/capability" } }],
    },
    {
      // A global mock outside any test directory.
      code: "vi.mock('@yourfriendaaron/capability/jwt');",
      filename: "/repo/apps/crm/vitest.setup.ts",
      errors: [{ messageId: "authModuleMocked" }],
    },
    {
      code: "vi.mock('../auth/verifier.js');",
      filename: "/repo/apps/crm/src/testing/harness.ts",
      errors: [{ messageId: "authModuleMocked" }],
    },
    {
      code: "jest.mock('../identity/session.js');",
      filename: "/repo/apps/crm/src/__mocks__/app.ts",
      errors: [{ messageId: "authModuleMocked" }],
    },
    {
      code: "vi.spyOn(auth, 'verifyToken').mockResolvedValue(principal);",
      filename: testFile,
      errors: [{ messageId: "verifierSpied", data: { name: "verifyToken" } }],
    },
    {
      code: "vi.spyOn(verifier, 'verify').mockImplementation(async () => ctx);",
      filename: "/repo/apps/crm/src/testing/harness.ts",
      errors: [{ messageId: "verifierSpied", data: { name: "verify" } }],
    },
    {
      // A replacement written by hand on what production reads.
      code: "import { verifier } from '../src/server.js'; verifier.verify = fakeVerified;",
      filename: testFile,
      errors: [{ messageId: "verifierReplaced", data: { name: "verify" } }],
    },
    {
      code: "import { auth } from '../src/auth.js'; Object.defineProperty(auth, 'verifyToken', { value: fake });",
      filename: testFile,
      errors: [{ messageId: "verifierReplaced", data: { name: "verifyToken" } }],
    },
    {
      code: "vi.stubEnv('DISABLE_AUTH', '1');",
      filename: testFile,
      errors: [{ messageId: "authSwitchedOff", data: { name: "DISABLE_AUTH" } }],
    },
    {
      code: "process.env.AUTH_DISABLED = 'true';",
      filename: "/repo/apps/crm/vitest.setup.ts",
      errors: [{ messageId: "authSwitchedOff", data: { name: "AUTH_DISABLED" } }],
    },
    {
      code: "const app = createApp({ skipAuth: true });",
      filename: testFile,
      errors: [{ messageId: "authSwitchedOff", data: { name: "skipAuth" } }],
    },
    {
      code: "const app = createApp({ auth: false });",
      filename: testFile,
      errors: [{ messageId: "authSwitchedOff", data: { name: "auth" } }],
    },
    {
      code: "const app = createApp({ requireAuth: false, authEnabled: false, authRequired: false });",
      filename: "/repo/apps/crm/src/__mocks__/app.ts",
      errors: [{ messageId: "authSwitchedOff" }, { messageId: "authSwitchedOff" }, { messageId: "authSwitchedOff" }],
    },
    {
      code: "vi.stubEnv('AUTH_ENABLED', 'false');",
      filename: testFile,
      errors: [{ messageId: "authSwitchedOff", data: { name: "AUTH_ENABLED" } }],
    },
    {
      code: "process.env.AUTH_REQUIRED = '0';",
      filename: testFile,
      errors: [{ messageId: "authSwitchedOff", data: { name: "AUTH_REQUIRED" } }],
    },
    {
      code: "vi.mock('../src/gate.js'); vi.spyOn(gate, 'admit').mockReturnValue(true);",
      filename: testFile,
      options: [{ tests: ["**/test/**"], modules: ["**/gate"], allow: [], verifiers: ["admit"] }],
      errors: [{ messageId: "authModuleMocked" }, { messageId: "verifierSpied" }],
    },
    {
      // Another harness, brought in by the `mockers` option: a stub replaces
      // the verifier with no chain to read.
      code: "sinon.stub(verifier, 'verify');",
      filename: testFile,
      options: [{ tests: ["**/test/**"], modules: ["**/gate"], allow: [], verifiers: ["verify"], mockers: ["sinon"] }],
      errors: [{ messageId: "verifierSpied", data: { name: "verify" } }],
    },
  ],
});

tester.run("object-key-from-generator", objectKeyFromGenerator, {
  valid: [
    "await objects.presignPut({ key: newObjectKey('invoices'), contentType, size });",
    "const key = newObjectKey('invoices'); await objects.presignPut({ key, contentType, size });",
    "await objects.presignGet({ key: row.object_key, ttl });",
    "await ports.objects.head(row.object_key);",
    "await objects.delete(file.objectKey);",
    "async function read(objects, key) { return objects.readRange(key, { start: 0, end: 10 }); }",
    // A Map or Set `delete` is not the port.
    "cache.delete('invoices/1'); seen.delete(`k${id}`);",
    "await objects.list('invoices/');",
    "await objects.presignPut({ contentType, size });",
    // A cycle of `const` bindings reads as not composed, not as an endless chase.
    "const p = q; const q = p; await objects.delete(p);",
  ],
  invalid: [
    {
      code: "await objects.presignPut({ key: 'invoices/fixed', contentType });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "await objects.presignPut({ key: `invoices/${record.id}`, contentType });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "await objects.presignGet({ key: `invoices/${id}`, ttl });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "await objects.presignPut({ key: 'invoices/' + filename });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "const key = `invoices/${id}`; await objects.presignPut({ key, contentType });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "await objects.presignPut({ key: buildKey(id), contentType });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "await ports.objects.head(`invoices/${id}`);",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "const key = 'a/' + id; await objectStore.delete(key);",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      code: "await fileObjects.readRange(keyFor(id), range);",
      errors: [{ messageId: "keyNotGenerated" }],
    },
    {
      // A chain of `const` bindings as long as the file writes.
      code: "const k6 = 'invoices/' + id; const k5 = k6; const k4 = k5; const k3 = k4; const k2 = k3; const k1 = k2; await objects.presignPut({ key: k1, contentType });",
      errors: [{ messageId: "keyNotGenerated" }],
    },
  ],
});
