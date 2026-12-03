/**
 * The app declaration (`ARCH-26`): `apps/<app>/app.json`, the data from which
 * shared code (the kernel, infrastructure, scripts, root config and root
 * tests) learns which apps exist and what each needs, so adding an app is a
 * new directory under `apps/` and no edit outside it.
 *
 * `AppDeclarationSchema` is the declaration, `APP_DECLARATION_JSON_SCHEMA` the
 * same as JSON Schema, `readAppDeclarations` validates a tree's declarations
 * and orders them, and `discoverApps(root)` reads them from disk and throws on
 * any failure. This module is `@yourfriendaaron/capability/app-declarations`, which a
 * deployed kernel or script imports at run time: it needs zod and Node's
 * builtins alone. The conformance checks re-export it.
 */

import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { KERNEL_NAME } from "./kernel-name.js";

/** An app identifier: the directory name under `apps/`, permanent; lower-case words joined by single hyphens. */
export const APP_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/**
 * The longest app identifier: Postgres cuts an identifier at 63 bytes, so
 * `<name>_migration_owner` and any role suffix up to 23 bytes still fit.
 */
export const APP_NAME_MAX_LENGTH = 40;
/** An app's database name, at most 63 bytes (a Postgres identifier). */
export const APP_DATABASE_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
/** An agent surface's path: absolute, lower-case segments, no `.` or `..` segment, no trailing slash. */
export const APP_AGENT_PATH_PATTERN = /^(?:\/(?!\.{1,2}(?:\/|$))[a-z0-9._~-]+)+$/;
/** A production origin: `https`, a lower-case host and an optional port, nothing after it. */
export const APP_ORIGIN_PATTERN = /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/;
/** The declaration's file name, in each app's directory. */
export const APP_DECLARATION_FILE = "app.json";

const appName = z.string().max(APP_NAME_MAX_LENGTH).regex(APP_NAME_PATTERN);


/** A host as DNS resolves it: a trailing dot names the same host. */
const hostOf = (origin: string): string => new URL(origin).hostname.replace(/\.$/, "");

/** Whether `value` is an origin as a URL reads it back: no default port, no out-of-range one. */
function isOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

/** `apps/<app>/app.json`. Unknown fields are refused, so a typo fails; `extensions` is the adopter's to validate. */
export const AppDeclarationSchema = z.strictObject({
  /** Equals the directory name. */
  name: appName,
  /** Exactly one `kernel` per repository. */
  kind: z.enum(["kernel", "app"]),
  /** The human name. */
  label: z.string().min(1),
  local: z.strictObject({
    /** The `https` loopback port the app serves on locally; unique across declarations. */
    port: z.number().int().min(1).max(65535),
    /** A module, relative to the app's directory, exporting `appStack(machine, app)`: the app's dev-stack commands. */
    stack: z.string().min(1).optional(),
  }),
  production: z.strictObject({
    /** The production origin; unique. */
    origin: z
      .string()
      .regex(APP_ORIGIN_PATTERN)
      .refine(isOrigin, "is not an origin as a URL reads it back (no :443, a port from 1 to 65535)")
      .refine((value) => !isOrigin(value) || !new URL(value).hostname.endsWith("."), "ends its host with a dot, which names the same host as without it"),
    /** Whether the app is in production: `false` keeps it out of the production manifest, database, infrastructure and deploy plan. Required, so no app reaches production by omission; the kernel's is `true`. */
    deploy: z.boolean(),
  }),
  /**
   * The app's agent surface (`MCP-01`): `path`, under the app's origin, is a
   * second resource of the app in every environment's manifest (`JWT-16`).
   * `connector` makes `<name>-connector` the app's approved agent connector
   * (`IDN-04`), its one resource that path; `redirectUris` are its manifest
   * client's per environment, and an environment with none lists no client.
   */
  agent: z
    .strictObject({
      path: z.string().regex(APP_AGENT_PATH_PATTERN),
      connector: z
        .strictObject({
          redirectUris: z.strictObject({ local: z.array(z.string().min(1)).optional(), production: z.array(z.string().min(1)).optional() }).optional(),
        })
        .optional(),
    })
    .optional(),
  /** The app's own database; unique. */
  database: z.string().regex(APP_DATABASE_PATTERN),
  /** Apps that must be up (locally) or deployed (in production) first; an `app` depends on the `kernel` implicitly. */
  dependsOn: z.array(appName).optional(),
  /** Adopter-owned fields, one key per concern. */
  extensions: z.record(z.string(), z.unknown()).optional(),
  /** The JSON Schema an editor validates the file against; discovery ignores it. */
  $schema: z.string().min(1).optional(),
});

/** `apps/<app>/app.json` as written. */
export type AppDeclaration = z.infer<typeof AppDeclarationSchema>;

/** The declaration as JSON Schema (draft 2020-12), for an editor or another language's validator. */
export const APP_DECLARATION_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  ...z.toJSONSchema(AppDeclarationSchema),
  title: "actionspace app declaration (apps/<app>/app.json)",
});

/** An app's agent surface as discovery returns it: `connector` present only when declared, its lists defaulted to none. */
export interface DiscoveredAgentSurface {
  readonly path: string;
  readonly connector?: { readonly redirectUris: { readonly local: readonly string[]; readonly production: readonly string[] } };
}

/** An app's approved agent connector's name (`IDN-04`): its client id and the name its machine grant names. */
export function connectorNameOf(app: { readonly name: string }): string {
  return `${app.name}-connector`;
}

/** A declaration as discovery returns it: defaults applied, with where the app lives. */
export interface DiscoveredApp {
  readonly name: string;
  readonly kind: "kernel" | "app";
  readonly label: string;
  readonly local: { readonly port: number; readonly stack?: string };
  readonly production: { readonly origin: string; readonly deploy: boolean };
  /** Present only when declared. */
  readonly agent?: DiscoveredAgentSurface;
  readonly database: string;
  /** As declared; the kernel dependency of an `app` is implicit and not listed. */
  readonly dependsOn: readonly string[];
  readonly extensions: Readonly<Record<string, unknown>>;
  /** `apps/<name>`, relative to the repository root. */
  readonly path: string;
  /** The app's directory on disk: the root joined with `path`. */
  readonly directory: string;
}

/** One reason discovery refuses the declarations, with the file it is about. */
export interface AppDeclarationFailure {
  /** `apps/<app>/app.json`, or `apps/*\/app.json` for a failure across declarations. */
  readonly file: string;
  readonly message: string;
}

/** Thrown by `discoverApps` with every failure found. */
export class AppDeclarationError extends Error {
  readonly failures: readonly AppDeclarationFailure[];
  constructor(failures: readonly AppDeclarationFailure[]) {
    super(`app declarations refused (ARCH-26):\n${failures.map((f) => `  ${f.file}: ${f.message}`).join("\n")}`);
    this.name = "AppDeclarationError";
    this.failures = failures;
  }
}

/** What `readAppDeclarations` reads: the repository root, the directory names under `apps/`, and a file by its repository-relative path. */
export interface AppDeclarationSource {
  readonly root: string;
  readonly directories: readonly string[];
  readonly file: (path: string) => string | undefined;
}

const ACROSS = `apps/*/${APP_DECLARATION_FILE}`;

/**
 * Every declaration under `apps/`, validated and ordered so each app follows
 * the apps it depends on (the kernel first), ties in directory-name order.
 * `apps` holds the valid declarations; `failures` names each missing or
 * invalid declaration, a name that is not its directory's, a `local.stack`
 * outside the app's directory, the kernel's identifier on any declaration but
 * the kernel's and any other on the kernel's, a duplicate port, database or
 * production host (two origins on one host, a trailing dot aside), a
 * `dependsOn` naming no declared app, a cycle, and no kernel.
 * With any failure, `apps` is not an order to act on.
 */
export function readAppDeclarations(source: AppDeclarationSource): { apps: DiscoveredApp[]; failures: AppDeclarationFailure[] } {
  const failures: AppDeclarationFailure[] = [];
  const valid: DiscoveredApp[] = [];
  for (const directory of [...source.directories].sort()) {
    const file = `apps/${directory}/${APP_DECLARATION_FILE}`;
    const fail = (message: string): void => {
      failures.push({ file, message });
    };
    const text = source.file(file);
    if (text === undefined) {
      fail(`missing: every directory under apps/ holds its declaration`);
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      fail("is not JSON");
      continue;
    }
    const parsed = AppDeclarationSchema.safeParse(value);
    if (!parsed.success) {
      fail(parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; "));
      continue;
    }
    const declaration = parsed.data;
    if (declaration.name !== directory) {
      fail(`name "${declaration.name}" is not its directory's name, "${directory}"`);
      continue;
    }
    if (declaration.kind === "kernel" ? declaration.name !== KERNEL_NAME : declaration.name === KERNEL_NAME) {
      fail(declaration.kind === "kernel" ? `the kernel's declaration is named "${declaration.name}"; the kernel's identifier is "${KERNEL_NAME}"` : `an app is named "${KERNEL_NAME}", the kernel's own identifier`);
      continue;
    }
    if (declaration.kind === "kernel" && !declaration.production.deploy) {
      fail("production.deploy is false on the kernel's declaration; the kernel is always in production");
      continue;
    }
    if (declaration.kind === "kernel" && declaration.agent !== undefined) {
      fail("agent is on the kernel's declaration; an agent surface is an app's");
      continue;
    }
    const stack = declaration.local.stack;
    if (stack !== undefined && (/^(?:[/\\]|[A-Za-z]:)/.test(stack) || stack.split(/[/\\]/).includes(".."))) {
      fail(`local.stack "${stack}" is not a path inside the app's directory`);
      continue;
    }
    const dependsOn = declaration.dependsOn ?? [];
    if (new Set(dependsOn).size !== dependsOn.length) {
      fail("dependsOn repeats an app");
      continue;
    }
    const path = `apps/${directory}`;
    const agent = declaration.agent;
    const redirectUris = agent?.connector?.redirectUris;
    valid.push(
      Object.freeze({
        name: declaration.name,
        kind: declaration.kind,
        label: declaration.label,
        local: Object.freeze(stack === undefined ? { port: declaration.local.port } : { port: declaration.local.port, stack }),
        production: Object.freeze({ origin: declaration.production.origin, deploy: declaration.production.deploy }),
        ...(agent === undefined
          ? {}
          : {
              agent: Object.freeze({
                path: agent.path,
                ...(agent.connector === undefined
                  ? {}
                  : { connector: Object.freeze({ redirectUris: Object.freeze({ local: Object.freeze([...(redirectUris?.local ?? [])]), production: Object.freeze([...(redirectUris?.production ?? [])]) }) }) }),
              }),
            }),
        database: declaration.database,
        dependsOn: Object.freeze([...dependsOn]),
        extensions: Object.freeze({ ...(declaration.extensions ?? {}) }),
        path,
        directory: join(source.root, path),
      }),
    );
  }

  for (const [field, value] of [
    ["local.port", (app: DiscoveredApp): string => String(app.local.port)],
    ["production.origin's host", (app: DiscoveredApp): string => hostOf(app.production.origin)],
    ["database", (app: DiscoveredApp): string => app.database],
  ] as const) {
    const seen = new Map<string, string>();
    for (const app of valid) {
      const held = seen.get(value(app));
      if (held === undefined) seen.set(value(app), app.name);
      else failures.push({ file: `${app.path}/${APP_DECLARATION_FILE}`, message: `${field} ${value(app)} is also ${held}'s` });
    }
  }

  const kernels = valid.filter((app) => app.kind === "kernel");
  // Only `apps/kernel/` may hold the kernel's declaration, so a second one fails as misnamed.
  if (source.directories.length > 0 && kernels.length === 0) {
    failures.push({ file: ACROSS, message: `no declaration is kind "kernel"; exactly one is, at apps/${KERNEL_NAME}/` });
  }

  const names = new Set(valid.map((app) => app.name));
  // A connector's name is a client id beside every app's own, and its redirect URIs reach no other app's host.
  for (const app of valid) {
    if (app.agent?.connector === undefined) continue;
    const file = `${app.path}/${APP_DECLARATION_FILE}`;
    if (names.has(connectorNameOf(app))) failures.push({ file, message: `agent.connector is named ${connectorNameOf(app)}, which is also an app's name` });
    const { local, production } = app.agent.connector.redirectUris;
    for (const [list, where, held] of [
      [local, "local port", (one: DiscoveredApp, url: URL): boolean => url.port === String(one.local.port)],
      [production, "host", (one: DiscoveredApp, url: URL): boolean => hostOf(url.href) === hostOf(one.production.origin)],
    ] as const) {
      for (const uri of list) {
        if (!URL.canParse(uri)) {
          failures.push({ file, message: `agent.connector.redirectUris holds "${uri}", which is not a URL` });
          continue;
        }
        const other = valid.find((one) => one.name !== app.name && held(one, new URL(uri)));
        if (other !== undefined) failures.push({ file, message: `agent.connector.redirectUris holds "${uri}", on ${other.name}'s ${where}` });
      }
    }
  }
  const declared = new Set(source.directories);
  for (const app of valid) {
    for (const dependency of app.dependsOn) {
      if (!declared.has(dependency)) failures.push({ file: `${app.path}/${APP_DECLARATION_FILE}`, message: `dependsOn names "${dependency}", which no directory under apps/ declares` });
    }
  }

  // Each app's edges: what it declares, and the kernel for an app.
  const kernel = kernels.length === 1 ? kernels[0]?.name : undefined;
  const edges = new Map(
    valid.map((app) => [
      app.name,
      [...new Set([...(app.kind === "app" && kernel !== undefined ? [kernel] : []), ...app.dependsOn])].filter((name) => names.has(name)),
    ]),
  );
  const ordered: DiscoveredApp[] = [];
  const placed = new Set<string>();
  while (ordered.length < valid.length) {
    const next = valid.find((app) => !placed.has(app.name) && (edges.get(app.name) ?? []).every((name) => placed.has(name)));
    if (next === undefined) {
      const left = valid.filter((app) => !placed.has(app.name)).map((app) => app.name);
      failures.push({ file: ACROSS, message: `dependsOn forms a cycle among ${left.join(", ")} (an app depends on the kernel implicitly)` });
      ordered.push(...valid.filter((app) => !placed.has(app.name)));
      break;
    }
    ordered.push(next);
    placed.add(next.name);
  }
  return { apps: ordered, failures };
}

/** Whether a file or directory name is build, test or install output: `node_modules`, `dist`, `build`, `coverage`, a `*.tsbuildinfo` or a dot entry. */
export function isAppOutputEntry(name: string): boolean {
  return name === "node_modules" || name === "dist" || name === "build" || name === "coverage" || name.endsWith(".tsbuildinfo") || name.startsWith(".");
}

/**
 * Whether a directory under `apps/` is an app, given the paths of the files
 * in it, relative to it: it is when one file's path passes through no output
 * (`isAppOutputEntry`). A directory holding nothing else, such as a removed
 * app's leftover `node_modules`, is skipped rather than reported as missing
 * its declaration. Discovery on disk and the repository checks' tree both
 * decide by this one rule.
 */
export function isAppDirectory(files: Iterable<string>): boolean {
  for (const file of files) {
    if (!file.split("/").some(isAppOutputEntry)) return true;
  }
  return false;
}

/** The files under `dir`, relative to it, lazily and without entering an output directory, for `isAppDirectory`. */
function* filesUnder(dir: string, prefix = ""): Generator<string> {
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    if (isAppOutputEntry(entry.name)) continue;
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) yield* filesUnder(dir, path);
    else if (entry.isFile() || entry.isSymbolicLink()) yield path;
  }
}

/**
 * Each directory's name and whether its `app.json` parses to an object of
 * kind `kernel`, for every directory that holds one that parses to an object.
 * The one reading of which app is the kernel, for code that must know before
 * the declarations are validated.
 */
export function declaredAppKinds(source: AppDeclarationSource): { name: string; kernel: boolean }[] {
  return source.directories.flatMap((name) => {
    const text = source.file(`apps/${name}/${APP_DECLARATION_FILE}`);
    if (text === undefined) return [];
    try {
      const value = JSON.parse(text) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      return [{ name, kernel: (value as { kind?: unknown }).kind === "kernel" }];
    } catch {
      return [];
    }
  });
}

/**
 * The declarations under `<root>/apps/`, read from disk, validated and in
 * dependency order (`readAppDeclarations`). Throws `AppDeclarationError`
 * naming every failure. A root with no `apps/` directory declares nothing,
 * and a directory holding only output (`isAppDirectory`) is no app.
 */
export function discoverApps(root: string): DiscoveredApp[] {
  const apps = join(root, "apps");
  const directories = existsSync(apps)
    ? readdirSync(apps, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && isAppDirectory(filesUnder(join(apps, entry.name))))
        .map((entry) => entry.name)
    : [];
  const { apps: discovered, failures } = readAppDeclarations({
    root,
    directories,
    file: (path) => {
      const full = join(root, path);
      return existsSync(full) && lstatSync(full).isFile() ? readFileSync(full, "utf8") : undefined;
    },
  });
  if (failures.length > 0) throw new AppDeclarationError(failures);
  return discovered;
}
