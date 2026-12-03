/**
 * `ARCH-01` over the resolved dependency graph (`contracts/guides/enforcement.md`,
 * "Layer boundaries"): sees aliases, package hops and cycles a per-file lint rule cannot.
 *
 * Types are structurally compatible with dependency-cruiser's `IConfiguration`
 * so adopters don't take that dependency (`WF-08`).
 *
 * Known gaps:
 *   - Rules match direct edges, so a non-layer module (`src/lib/`) launders an
 *     arrow; reachability can't replace this, since surfaces reach the domain via capabilities.
 *   - A renamed layer directory needs `layerBoundaries(paths)`.
 *   - An unresolvable dynamic `import()` matches nothing (compose `not-to-unresolvable`).
 *   - Runtime reach-around (shelling out, the wire) has no import edge.
 *   - The domain axis reads `<layer>/<domain>/`; an unscoped tree draws no cross-domain arrow.
 *   - Whether a connector-importing capability declares `external` (`CAP-08`).
 */

import { cite } from "../cite.js";

/** One dependency-cruiser path condition. Regular expressions, not globs. */
export interface BoundaryPathCondition {
  path?: string;
  pathNot?: string;
  circular?: boolean;
}

export interface BoundaryRule {
  name: string;
  severity: "error" | "warn" | "info";
  comment: string;
  from: BoundaryPathCondition;
  to: BoundaryPathCondition;
}

export interface BoundaryConfig {
  forbidden: BoundaryRule[];
  options: {
    doNotFollow: { path: string };
    exclude: { path: string };
    tsPreCompilationDeps: boolean;
  };
}

/** Unanchored regex fragments, so a cruise from a subdirectory still matches. Defaults: `STACK.md` "Repository and deployment shape". */
export interface LayerPaths {
  surfaces: string;
  capabilities: string;
  domain: string;
  persistence: string;
  /** Domain-scoped (`CONN-02`), reached only from capabilities. */
  connectors: string;
  interface: string;
  app: string;
  packages: string;
}

/** Group 1 is the app name; `sameApp` turns it into `$1`. */
const APP = "(?:^|/)apps/([^/]+)";

export const DEFAULT_LAYER_PATHS: LayerPaths = {
  surfaces: `${APP}/src/surfaces/`,
  capabilities: `${APP}/src/capabilities/`,
  domain: `${APP}/src/domain/`,
  persistence: `${APP}/src/db/`,
  connectors: `${APP}/src/connectors/`,
  interface: `${APP}/ui/`,
  app: `${APP}/`,
  packages: "(?:^|/)packages/[^/]+/",
};

function either(...paths: string[]): string {
  return paths.map((path) => `(?:${path})`).join("|");
}

/**
 * Every same-app condition goes through this so a renamed app root cannot
 * defeat it. `$$1` is a literal `$1`; only the first group is replaced.
 */
function sameApp(path: string): string {
  return path.replace("([^/]+)", "$$1");
}

/** Group 2 is the domain, in every alternation branch (dependency-cruiser drops non-participating groups). */
function perDomain(path: string): string {
  return `${path}([^/]+)/`;
}

export function boundaryRules(paths: LayerPaths = DEFAULT_LAYER_PATHS): BoundaryRule[] {
  const { surfaces, capabilities, domain, persistence, connectors } = paths;

  const domainPrivate = [domain, persistence, connectors];

  return [
    {
      name: "no-surface-below-capabilities",
      severity: "error",
      comment:
        `A surface reaches the domain or the database directly. The only thing a surface calls is invoke(capability, input, ctx): ${cite("CAP-02")}, ${cite("ARCH-01")}. This fires on the resolved path, so it catches the chain through a helper that no single file shows.`,
      from: { path: surfaces },
      to: { path: either(domain, persistence) },
    },
    {
      name: "no-interface-below-capabilities",
      severity: "error",
      comment:
        `The interface imports domain or persistence code. The UI is a surface like any other (${cite("CAP-15")}), so it stops at the capability layer. It is also a browser bundle, and an import that reaches src/db/ puts a database driver and its credentials into the client build.`,
      from: { path: paths.interface },
      to: { path: either(domain, persistence) },
    },
    {
      name: "no-capability-to-persistence",
      severity: "error",
      comment:
        `A capability handler reaches persistence directly, skipping the domain. No arrow skips a layer: ${cite("ARCH-01")}. The handler calls a domain function and the domain function calls the repository.`,
      from: { path: capabilities },
      to: { path: persistence },
    },
    {
      name: "no-upward-from-capabilities",
      severity: "error",
      comment:
        `A capability imports a surface. No arrow points back up: ${cite("ARCH-01")}. A capability that knows its transport is a defect (${cite("CAP-03")}), and this is how it starts.`,
      from: { path: capabilities },
      to: { path: surfaces },
    },
    {
      name: "no-upward-from-domain",
      severity: "error",
      comment:
        `The domain imports a capability or a surface. The domain layer is pure and testable with no server running: ${cite("ARCH-05")}. An upward import makes it neither.`,
      from: { path: domain },
      to: { path: either(capabilities, surfaces) },
    },
    {
      name: "no-upward-from-persistence",
      severity: "error",
      comment:
        `Persistence imports a layer above it. Schema and repositories are the bottom of the graph: ${cite("ARCH-01")}. An upward import here is what turns the layering into a cycle.`,
      from: { path: persistence },
      to: { path: either(domain, capabilities, surfaces) },
    },
    {
      name: "no-cross-app-dependency",
      severity: "error",
      comment:
        `One app depends on another app's source, directly or through a package. Cross-app code goes through packages/ and cross-app data goes over HTTP with a kernel-minted token: ${cite("ARCH-15")}, ${cite("SEC-13")}. The lint rule of the same name reads the specifier; this reads the resolved graph, so it also catches an alias and a package that reaches back into an app.`,
      from: { path: paths.app },
      to: { path: paths.app, pathNot: sameApp(paths.app) },
    },
    {
      name: "no-cross-domain-dependency",
      severity: "error",
      comment:
        `One domain reaches into another domain's domain layer, its schema, or its connector. Below the surfaces every arrow is drawn inside one domain, and one domain reaches another only by invoking that domain's capability, which is the one path carrying the authorization gate and the audit row: ${cite("ARCH-02")} and its layering section, ${cite("CAP-02")}, ${cite("CONN-02")}. An import into the other domain's capabilities/ directory is the permitted arrow and this rule does not draw it.`,
      from: { path: either(...[capabilities, ...domainPrivate].map(perDomain)) },
      to: {
        path: either(...domainPrivate.map((layer) => perDomain(sameApp(layer)))),
        pathNot: either(...domainPrivate.map((layer) => `${sameApp(layer)}$2/`)),
      },
    },
    {
      name: "no-surface-to-connector",
      severity: "error",
      comment:
        `A surface or the interface imports a connector. The only thing a surface calls is invoke(capability, input, ctx): ${cite("CAP-02")}. A connector owns an OAuth dance, a refresh path and a credential accessor (${cite("CONN-02")}), so from the interface this arrow puts a vendor credential path into a browser bundle, and from a surface it is business logic in a projection.`,
      from: { path: either(surfaces, paths.interface) },
      to: { path: connectors },
    },
    {
      name: "no-domain-to-connector",
      severity: "error",
      comment:
        `The domain layer or persistence imports a connector. The domain layer is pure and testable with no server running: ${cite("ARCH-05")}. A connector is a third-party HTTP client with stored credentials, so this arrow makes the domain untestable and puts an outbound call under a layer that declares none. The capability layer is where a connector is reached, and its \`external\` side effect (${cite("CAP-08")}) is what declares it.`,
      from: { path: either(domain, persistence) },
      to: { path: connectors },
    },
    {
      name: "no-upward-from-connectors",
      severity: "error",
      comment:
        `A connector imports a capability or a surface. No arrow points back up: ${cite("ARCH-01")}. A connector translates a vendor's protocol and knows nothing about the operation that called it, so an upward import here is the same defect ${cite("CAP-03")} names one layer over.`,
      from: { path: connectors },
      to: { path: either(capabilities, surfaces) },
    },
    {
      name: "no-package-to-app",
      severity: "error",
      comment:
        `A shared package imports an app. Shared types live in packages/ and the arrow runs one way: ${cite("ARCH-10")}. A package that knows about an app is not shared, and it silently makes every other app that pins it depend on that one.`,
      from: { path: paths.packages, pathNot: "(?:^|/)node_modules/" },
      to: { path: paths.app },
    },
    {
      name: "no-circular",
      severity: "error",
      comment:
        `A dependency cycle. Strictly downward means acyclic: ${cite("ARCH-01")}. One of the arrows in any cycle points back up, and no file in the cycle looks wrong on its own, which is why this is the check that has to be a graph.`,
      from: {},
      to: { circular: true },
    },
  ];
}

/** Reads TypeScript source, since a build erases the boundaries. */
export function layerBoundaries(paths: LayerPaths = DEFAULT_LAYER_PATHS): BoundaryConfig {
  return {
    forbidden: boundaryRules(paths),
    options: {
      doNotFollow: { path: "(?:^|/)node_modules/" },
      exclude: { path: "(?:^|/)(?:node_modules|dist|build|coverage)/" },
      tsPreCompilationDeps: true,
    },
  };
}

export const BOUNDARY_RULE_NAMES = boundaryRules().map((rule) => rule.name);

/** The rule IDs each boundary holds; a row of the generated enforcement table. */
export const BOUNDARY_ENFORCES: Readonly<Record<string, readonly string[]>> = {
  "no-surface-below-capabilities": ["CAP-02", "ARCH-01", "CAP-01", "AUD-03", "AUD-08", "AUD-16", "AUTHZ-07"],
  "no-interface-below-capabilities": ["CAP-02", "CAP-15", "ARCH-01"],
  "no-capability-to-persistence": ["ARCH-01"],
  "no-upward-from-capabilities": ["ARCH-01", "CAP-03"],
  "no-upward-from-domain": ["ARCH-01", "ARCH-05"],
  "no-upward-from-persistence": ["ARCH-01"],
  "no-cross-domain-dependency": ["ARCH-02", "CAP-02", "CONN-02"],
  "no-surface-to-connector": ["CAP-02", "CONN-02"],
  "no-domain-to-connector": ["ARCH-05"],
  "no-upward-from-connectors": ["ARCH-01", "CAP-03"],
  "no-cross-app-dependency": ["ARCH-15", "SEC-13"],
  "no-package-to-app": ["ARCH-10"],
  "no-circular": ["ARCH-01"],
};

export default layerBoundaries;
