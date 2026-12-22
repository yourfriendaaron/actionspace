/** The surface boundary rules: `CAP-02`, `CAP-03`, `ARCH-15`, `STACK.md` "On the HTTP framework". */

import rule from "../../src/eslint/rules/no-surface-db-access.js";
import noLogic from "../../src/eslint/rules/no-logic-in-surface.js";
import noFramework from "../../src/eslint/rules/no-framework-import-below-surfaces.js";
import noIdiom from "../../src/eslint/rules/no-foreign-framework-idiom.js";
import noCrossApp from "../../src/eslint/rules/no-cross-app-import.js";
import { capabilityFile, domainFile, surfaceFile, tester } from "./tester.js";

tester.run("no-surface-db-access", rule, {
  valid: [
    { code: 'import { invoke } from "@yourfriendaaron/capability";', filename: surfaceFile },
    // The same import is the point one directory over.
    { code: 'import { db } from "../db/client.js";', filename: capabilityFile },
    { code: 'import { firms } from "../firm-repository.js";', filename: capabilityFile },
    { code: 'import { eq } from "drizzle-orm";', filename: domainFile },
    // A neighbouring module whose name only ends the same way.
    { code: 'import { render } from "../repository-view.js";', filename: surfaceFile },
    // The database runtime's logger carries no handle.
    { code: 'import { createLogger } from "@yourfriendaaron/runtime-pg";', filename: surfaceFile },
    { code: 'import type { pgHandleOf } from "@yourfriendaaron/runtime-pg";', filename: surfaceFile },
    // A type carries no handle and no driver.
    { code: 'import type { Pool } from "pg";', filename: surfaceFile },
    { code: 'import type { firms } from "../db/schema.js";', filename: surfaceFile },
  ],
  invalid: [
    {
      code: 'import { createLogger, pgHandleOf } from "@yourfriendaaron/runtime-pg";',
      filename: surfaceFile,
      errors: [{ messageId: "handleInSurface", data: { source: "@yourfriendaaron/runtime-pg", names: "pgHandleOf" } }],
    },
    {
      code: 'import { eq } from "drizzle-orm";',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface", data: { source: "drizzle-orm" } }],
    },
    {
      code: 'import { firms } from "../db/schema.js";',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface" }],
    },
    {
      // The three spellings used here; a glob without a trailing wildcard misses the `.js` suffix.
      code: 'import { firms } from "../repository.js";',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface", data: { source: "../repository.js" } }],
    },
    {
      code: 'import { firms } from "../firm-repository.js";',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface", data: { source: "../firm-repository.js" } }],
    },
    {
      code: 'import { firms } from "../note.repository.js";',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface", data: { source: "../note.repository.js" } }],
    },
    {
      // Laundered through a barrel re-export.
      code: 'export { firmRepository } from "../repositories/firm.js";',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface" }],
    },
    {
      code: 'const { Pool } = require("pg");',
      filename: surfaceFile,
      errors: [{ messageId: "dbInSurface" }],
    },
  ],
});

tester.run("no-logic-in-surface", noLogic, {
  valid: [
    {
      code: "const out = await invoke(createFirm, input, ctx); return c.json(out, 201);",
      filename: surfaceFile,
    },
    {
      // Transport logic belongs here.
      code: "const out = await invoke(listFirms, input, ctx); if (accept === 'text/csv') { render(); }",
      filename: surfaceFile,
    },
    { code: "import { price } from '../domain/pricing.js';", filename: capabilityFile },
    {
      // A same-named parameter in another function is not that variable (scope-resolved).
      code: "async function handle(c) { const out = await invoke(getFirm, input, ctx); return render(c, out); }\nfunction render(c, out) { if (typeof out !== 'object') { return undefined; } return c.json(out); }",
      filename: surfaceFile,
    },
    {
      // Only a receiver that came out of `invoke` counts.
      code: "const accepted = formats.filter((f) => f === 'application/json');",
      filename: surfaceFile,
    },
    // Selections without a conditional or `.filter`: deliberately out of scope, named in the rule's header.
    {
      code: "const out = await invoke(listFirms, input, ctx); const first = out.items.find((i) => i.state === 'open');",
      filename: surfaceFile,
    },
    {
      code: "const out = await invoke(listFirms, input, ctx); const label = out.items.length && out.items[0].name;",
      filename: surfaceFile,
    },
    {
      code: "const out = await invoke(listFirms, input, ctx); const chosen = out.items[0];",
      filename: surfaceFile,
    },
  ],
  invalid: [
    {
      code: "import { price } from '../domain/pricing.js';",
      filename: surfaceFile,
      errors: [{ messageId: "domainImport" }],
    },
    {
      code: "const out = await invoke(listFirms, input, ctx); if (out.firms.length > 0) { return c.json(out); }",
      filename: surfaceFile,
      errors: [{ messageId: "domainConditional" }],
    },
    {
      code: "const { firm } = await invoke(getFirm, input, ctx); const label = firm.status === 'active' ? 'A' : 'B';",
      filename: surfaceFile,
      errors: [{ messageId: "domainConditional" }],
    },
    {
      // The spelling the rule's message names.
      code: "const out = await invoke(listFirms, input, ctx); const open = out.items.filter((i) => i.state === 'open');",
      filename: surfaceFile,
      errors: [{ messageId: "domainConditional" }],
    },
  ],
});

tester.run("no-framework-import-below-surfaces", noFramework, {
  valid: [
    { code: 'import { Hono } from "hono";', filename: surfaceFile },
    { code: 'import { z } from "zod";', filename: capabilityFile },
    // A relative file that shares a framework's name is the app's own module.
    { code: 'import { get } from "./http";', filename: capabilityFile },
    { code: 'import { connect } from "../server/connect";', filename: domainFile },
  ],
  invalid: [
    {
      code: 'import type { Context } from "hono";',
      filename: capabilityFile,
      errors: [{ messageId: "frameworkBelowSurface", data: { source: "hono" } }],
    },
    {
      code: 'import express from "express";',
      filename: domainFile,
      errors: [{ messageId: "frameworkBelowSurface" }],
    },
    {
      // A subpath of a listed framework is that framework's transport.
      code: 'import { halt } from "hono/http";',
      filename: capabilityFile,
      errors: [{ messageId: "frameworkBelowSurface", data: { source: "hono/http" } }],
    },
    {
      code: 'import { Router } from "express/lib/router";',
      filename: capabilityFile,
      errors: [{ messageId: "frameworkBelowSurface", data: { source: "express/lib/router" } }],
    },
  ],
});

tester.run("no-foreign-framework-idiom", noIdiom, {
  valid: [
    { code: "return c.json({ ok: true });", filename: surfaceFile },
    // Outside a surface the names mean nothing in particular.
    { code: "res.send(payload);", filename: domainFile },
    // A local named `next` is not a middleware continuation.
    { code: "const [current, next] = pair; const a = next();", filename: surfaceFile },
    { code: "const next = () => items[0]; const a = next();", filename: surfaceFile },
    { code: "function next() { return items[0]; }\nconst a = next();", filename: surfaceFile },
    // A computed variable key names nothing at author time.
    { code: "res[method](payload);", filename: surfaceFile },
    // The web's own Response and Request under the short names.
    { code: "async function read() { const res = await fetchWithDeadline(url, {}); if (!res.ok) throw new Error(); return res.json(); }", filename: surfaceFile },
    { code: "const res = new Response(null); res.headers.set('a', 'b');", filename: surfaceFile },
    { code: "function read(res: Response) { return res.ok; }", filename: surfaceFile },
    { code: "async function handler(req: Request): Promise<Response> { return forward(req.body); }", filename: surfaceFile },
    { code: "const req = c.req.raw; forward(req.body);", filename: surfaceFile },
  ],
  invalid: [
    {
      code: 'app.get("/x", (req, res) => { res.json(req.body); });',
      filename: surfaceFile,
      errors: [{ messageId: "expressResponse" }, { messageId: "expressRequest" }],
    },
    {
      // Express's types carry the web's names.
      code: 'import type { Request, Response } from "express"; function h(req: Request, res: Response) { res.json(req.body); }',
      filename: surfaceFile,
      errors: [{ messageId: "expressResponse" }, { messageId: "expressRequest" }],
    },
    {
      code: 'import type { Request } from "express"; function h(req: Request) { return req.body; }',
      filename: surfaceFile,
      errors: [{ messageId: "expressRequest" }],
    },
    {
      // The import is missing; the pair is still an Express handler's.
      code: "function h(req: Request, res: Response) { res.json(req.body); }",
      filename: surfaceFile,
      errors: [{ messageId: "expressResponse" }, { messageId: "expressRequest" }],
    },
    {
      // A standard Request has no `params`.
      code: "function h(req: Request) { return req.params.id; }",
      filename: surfaceFile,
      errors: [{ messageId: "expressRequest" }],
    },
    {
      code: "const res = ctx.res; res.send(payload);",
      filename: surfaceFile,
      errors: [{ messageId: "expressResponse" }],
    },
    {
      code: "res.json({ ok: true });",
      filename: surfaceFile,
      errors: [{ messageId: "expressResponse", data: { property: "json" } }],
    },
    {
      // The computed spelling names the same property.
      code: 'res["json"]({ ok: true });',
      filename: surfaceFile,
      errors: [{ messageId: "expressResponse", data: { property: "json" } }],
    },
    {
      code: "const name = req.body.name;",
      filename: surfaceFile,
      errors: [{ messageId: "expressRequest", data: { property: "body" } }],
    },
    {
      code: 'const name = req["body"].name;',
      filename: surfaceFile,
      errors: [{ messageId: "expressRequest", data: { property: "body" } }],
    },
    {
      // The third slot of `(req, res, next)`.
      code: "function middleware(a, b, next) { next(); }",
      filename: surfaceFile,
      errors: [{ messageId: "expressNext" }],
    },
    {
      // A `next` the file never declared: the copied-snippet case.
      code: "export function handle() { next(); }",
      filename: surfaceFile,
      errors: [{ messageId: "expressNext" }],
    },
  ],
});

tester.run("no-cross-app-import", noCrossApp, {
  valid: [
    { code: 'import { firms } from "./firm.js";', filename: capabilityFile },
    { code: 'import { invoke } from "@yourfriendaaron/capability";', filename: capabilityFile },
    { code: 'import { x } from "../../../../packages/types-core/src/index.js";', filename: capabilityFile },
  ],
  invalid: [
    {
      code: 'import { ledger } from "../../../billing/src/domain/ledger.js";',
      filename: capabilityFile,
      errors: [{ messageId: "crossAppImport" }],
    },
    {
      code: 'import { ledger } from "@/apps/billing/src/domain/ledger.js";',
      filename: capabilityFile,
      errors: [{ messageId: "crossAppImport" }],
    },
  ],
});
