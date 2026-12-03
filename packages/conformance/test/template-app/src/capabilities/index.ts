/**
 * The adopter's registry module `templates/agent-tool-names.test.ts` and
 * `templates/capability-snapshot.test.ts` import as
 * `../src/capabilities/index.js`, so the type checker holds those templates
 * against the app-side shape they read (`tsconfig.test.json` merges this
 * directory with the repository root through `rootDirs`). Vitest collects no
 * file here.
 */

/** A registered capability, as the tool-names template reads it. */
export interface RegisteredCapability {
  readonly name: string;
}

export interface AppRegistry {
  /** Every registered capability. */
  all(): readonly RegisteredCapability[];
  /** The registry as the committed snapshot renders it. */
  serialize(): Record<string, unknown>[];
  /** One row per capability, its offered and withheld cells. */
  surfaceMatrix(): Record<string, unknown>[];
}

export const registry: AppRegistry = {
  all: () => [],
  serialize: () => [],
  surfaceMatrix: () => [],
};
