import type { ESLint } from "eslint";

/** The `grandfathered` option of `no-real-clock`, read from a `<count> <path>` list. */
export function readGrandfathered(file: string | URL): Record<string, number>;

/** The plugin eslint.config.js registers as `hygiene`. */
declare const plugin: ESLint.Plugin;
export default plugin;
