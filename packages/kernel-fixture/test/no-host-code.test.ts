/**
 * The fixture adopter holds no host's code: every package it imports, statically
 * or dynamically, is one its manifest or the workspace root declares, and every
 * scoped workspace dependency is this repository's own.
 */

import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

/** Every module specifier: `import … from`, `export … from`, a bare `import "…"` and `import("…")`. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  for (const pattern of [/\bfrom\s+["']([^"']+)["']/g, /\bimport\s+["']([^"']+)["']/g, /\bimport\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of source.matchAll(pattern)) found.push(match[1] ?? "");
  }
  return found;
}

/** Every dependency the manifest in `dir` declares, by name. */
function dependenciesOf(dir: string): Record<string, string> {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
  return { ...manifest["dependencies"], ...manifest["devDependencies"], ...manifest["peerDependencies"] };
}

describe("the fixture adopter", () => {
  const declared = new Set([...Object.keys(dependenciesOf(ROOT)), ...Object.keys(dependenciesOf(resolve(ROOT, "../..")))]);
  const sources = files(ROOT).filter((file) => /\.(ts|tsx|mts|js|mjs|json)$/.test(file));

  it("imports only packages its manifest or the workspace root declares", () => {
    expect(sources.length).toBeGreaterThan(0);
    const undeclared = sources.flatMap((file) =>
      specifiers(readFileSync(file, "utf8"))
        .filter((specifier) => /^(@[a-z0-9-]+\/)?[a-z0-9][\w.-]*(\/|$)/.test(specifier))
        .map((specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/"))
        .filter((name) => !isBuiltin(name) && !declared.has(name))
        .map((name) => `${relative(ROOT, file)}: ${name}`),
    );
    expect(undeclared).toEqual([]);
  });

  it("depends on no workspace package but this repository's own", () => {
    const workspace = Object.entries(dependenciesOf(ROOT)).filter(([, spec]) => /^(workspace|file|link|git)/.test(spec));
    expect(workspace.length).toBeGreaterThan(0);
    expect(workspace.filter(([name, spec]) => !name.startsWith("@yourfriendaaron/") || !spec.startsWith("workspace:"))).toEqual([]);
  });

  it("reaches the kernel only through the package's published entry points, and no file outside itself", () => {
    const deep = sources.flatMap((file) =>
      specifiers(readFileSync(file, "utf8"))
        .filter(
          (specifier) =>
            specifier.includes("packages/kernel") ||
            (specifier.startsWith(".") && !resolve(dirname(file), specifier).startsWith(ROOT)),
        )
        .map((specifier) => `${relative(ROOT, file)}: ${specifier}`),
    );
    expect(deep).toEqual([]);
  });
});
