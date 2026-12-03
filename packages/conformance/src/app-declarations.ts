/**
 * The checks that hold the app declarations (`ARCH-26`) over a repository:
 * `checkAppDeclarations` (every declaration valid, and every app declared once
 * any is), `checkAppsDeclared` (every app declared, warn-first for a tree that
 * declares none) and `checkSharedFilesNameNoApp` (no shared file names an
 * app). The declaration itself and its discovery are `discover-apps.ts`.
 */

import type { Check, LocatedFinding } from "./check.js";
import { cite } from "./cite.js";
import { APP_DECLARATION_FILE, declaredAppKinds, isAppDirectory, readAppDeclarations } from "./discover-apps.js";
import { directoriesUnder, kernelPathSkipped, sharedNameExempt } from "./repository-tree.js";
import type { RepositoryTree } from "./repository-tree.js";

export {
  APP_DATABASE_PATTERN,
  APP_DECLARATION_FILE,
  APP_DECLARATION_JSON_SCHEMA,
  APP_NAME_PATTERN,
  APP_NAME_MAX_LENGTH,
  APP_ORIGIN_PATTERN,
  AppDeclarationError,
  AppDeclarationSchema,
  declaredAppKinds,
  discoverApps,
  isAppDirectory,
  readAppDeclarations,
} from "./discover-apps.js";
export type { AppDeclaration, AppDeclarationFailure, AppDeclarationSource, DiscoveredApp } from "./discover-apps.js";

// --- The checks over a repository ---------------------------------------------------------------

/** The directories under `apps/` that are apps, by the rule discovery on disk uses (`isAppDirectory`). */
function appDirectories(tree: RepositoryTree): string[] {
  return directoriesUnder(tree, "apps").filter((name) => {
    const prefix = `apps/${name}/`;
    return isAppDirectory([...tree.files.keys()].filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)));
  });
}

/** A tree's `apps/` declarations as `readAppDeclarations` reads them. */
function treeDeclarations(tree: RepositoryTree): { directories: string[]; declared: string[]; result: ReturnType<typeof readAppDeclarations> } {
  const directories = appDirectories(tree);
  const declared = directories.filter((name) => tree.files.has(`apps/${name}/${APP_DECLARATION_FILE}`));
  return { directories, declared, result: readAppDeclarations({ root: tree.root, directories, file: (path) => tree.files.get(path) }) };
}

const appOf = (file: string): string => {
  const name = /^apps\/([^/]+)\//.exec(file)?.[1];
  return name === undefined || name === "*" ? "apps" : name;
};

/**
 * Once any directory under `apps/` holds `app.json`, every declaration is
 * valid and every directory holds one (`readAppDeclarations`'s failures). A
 * tree that declares no app is `checkAppsDeclared`'s.
 */
export function checkAppDeclarations(tree: RepositoryTree): { ok: boolean; findings: LocatedFinding[] } {
  const { declared, result } = treeDeclarations(tree);
  if (declared.length === 0) return { ok: true, findings: [] };
  const findings = result.failures.map((failure) => ({
    app: appOf(failure.file),
    rules: ["ARCH-26"],
    message: `${failure.file}: ${failure.message} (${cite("ARCH-26")}; templates/app.template.json is the shape).`,
  }));
  return { ok: findings.length === 0, findings };
}

/** Every directory under `apps/` holds `app.json`: reported here only while none does, `checkAppDeclarations`'s otherwise. */
export function checkAppsDeclared(tree: RepositoryTree): { ok: boolean; findings: LocatedFinding[] } {
  const { directories, declared } = treeDeclarations(tree);
  if (declared.length > 0) return { ok: true, findings: [] };
  const findings = directories.map((name) => ({
    app: name,
    rules: ["ARCH-26"],
    message: `apps/${name}/${APP_DECLARATION_FILE} is missing: write each app's declaration (templates/app.template.json), then read apps from the declarations wherever a shared file lists them (${cite("ARCH-26")}).`,
  }));
  return { ok: findings.length === 0, findings };
}

/** A shared path the name check allows, with the reason it must name an app. */
export interface AppNameAllowance {
  /** A file, or a directory ending in `/`, relative to the repository root. */
  path: string;
  reason: string;
}

/** The option of `checkSharedFilesNameNoApp`. */
export interface AppNamesOptions {
  /** Each shared path that must name an app, with its reason; recorded in `doctrine-local/exemptions.md` too. */
  allowed?: readonly AppNameAllowance[];
}

/** The word segments of a line: split at every non-alphanumeric and at each camel-case boundary, lower-cased. */
function segments(line: string): string[] {
  const out: string[] = [];
  for (const token of line.match(/[A-Za-z0-9]+/g) ?? []) {
    const split = token.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
    for (const part of split.split(" ")) out.push(part.toLowerCase());
  }
  return out;
}

/** Whether `words` holds `name`'s words in a row: `notes-app` as `notes-app`, `notes_app`, `NOTES_APP`, `notesApp` or `NotesApp`. */
function holds(words: readonly string[], name: readonly string[]): boolean {
  for (let start = 0; start + name.length <= words.length; start += 1) {
    if (name.every((word, offset) => words[start + offset] === word)) return true;
  }
  return false;
}

/**
 * The app identifiers to look for: every `app.json` under `apps/` that parses
 * to an object of kind other than `kernel` names its directory. A declaration
 * the schema refuses still names its app, so an invalid one hides nothing.
 */
function declaredKinds(tree: RepositoryTree): { name: string; kernel: boolean }[] {
  return declaredAppKinds({ root: tree.root, directories: appDirectories(tree), file: (path) => tree.files.get(path) });
}

/**
 * No shared file names a declared app (`ARCH-26`), as whole words in any case
 * or separator style: `notes-app`, `notes_app`, `NOTES_APP`, `notesApp`,
 * `NotesApp`. Shared files are every file outside `apps/` and every file in
 * the kernel's directory (the app declared `kind: "kernel"`). Exempt: every
 * other app's directory, `docs/`, `doctrine-local/`, `.beads/` and
 * `.actionspace/`, any lockfile, the same paths inside the kernel's directory
 * and its `dist` and dot directories, and each path `allowed` names with a
 * reason. The kernel's identifier is the core's own word and is not looked
 * for. Reads the tree's `shared` files (`readRepository` reads them once an
 * app is declared), or its files when it has none.
 */
export function checkSharedFilesNameNoApp(tree: RepositoryTree, options: AppNamesOptions = {}): { ok: boolean; findings: LocatedFinding[] } {
  const findings: LocatedFinding[] = [];
  const allowed = options.allowed ?? [];
  for (const allowance of allowed) {
    if (typeof allowance.reason !== "string" || allowance.reason.trim() === "") {
      findings.push({
        app: "apps",
        rules: ["ARCH-26"],
        message: `appNames.allowed lists ${allowance.path} with no reason; each allowed path says why it must name an app (${cite("ARCH-26")}).`,
      });
    }
  }
  const declared = declaredKinds(tree);
  const kernels = declared.filter((app) => app.kernel).map((app) => `apps/${app.name}/`);
  const names = declared.filter((app) => !app.kernel).map(({ name }) => ({ name, words: name.split("-") }));
  if (names.length === 0) return { ok: findings.length === 0, findings };
  const isAllowed = (path: string): boolean =>
    allowed.some(({ path: given, reason }) => {
      if (typeof reason !== "string" || reason.trim() === "") return false;
      const at = given.replace(/^\.\//, "");
      return at.endsWith("/") ? path.startsWith(at) : path === at || path.startsWith(`${at}/`);
    });
  // The kernel's files come from `shared` when it was read (git's view, nothing ignored), else from the tree.
  const files = new Map<string, string>();
  for (const [path, text] of tree.files) {
    const inKernel = kernels.find((dir) => path.startsWith(dir));
    if (inKernel !== undefined ? tree.shared === undefined : !path.startsWith("apps/")) files.set(path, text);
  }
  for (const [path, text] of tree.shared ?? []) if (!files.has(path)) files.set(path, text);
  for (const path of [...files.keys()].sort()) {
    const inKernel = kernels.find((dir) => path.startsWith(dir));
    const exempt = inKernel !== undefined ? kernelPathSkipped(path.slice(inKernel.length)) : sharedNameExempt(path);
    if (exempt || isAllowed(path)) continue;
    const lines = (files.get(path) ?? "").split("\n");
    const hits = new Map<string, number[]>();
    lines.forEach((line, index) => {
      const words = segments(line);
      for (const { name, words: wanted } of names) {
        if (holds(words, wanted)) hits.set(name, [...(hits.get(name) ?? []), index + 1]);
      }
    });
    for (const [name, at] of hits) {
      const shown = at.slice(0, 5).join(", ") + (at.length > 5 ? `, and ${at.length - 5} more` : "");
      findings.push({
        app: name,
        rules: ["ARCH-26"],
        message: `${path} names the app "${name}" (line ${shown}): read the apps and their values from the declarations (discoverApps) instead, or allow the path with its reason in appNames.allowed (${cite("ARCH-26")}).`,
      });
    }
  }
  return { ok: findings.length === 0, findings };
}

export const appDeclarationsCheck: Check = {
  name: "checkAppDeclarations",
  enforces: ["ARCH-26"],
  description:
    "Once any directory under apps/ holds app.json, every one does and each is valid: the schema, a name equal to its directory, a local.stack inside the app, no duplicate port, origin or database, every dependsOn a declared app, no cycle, exactly one kernel.",
  runOnce: ({ tree }) => checkAppDeclarations(tree).findings,
};

export const appsDeclaredCheck: Check = {
  name: "checkAppsDeclared",
  enforces: ["ARCH-26"],
  description: "Every directory under apps/ holds its app.json declaration (reported here while no app is declared; checkAppDeclarations reports a missing one after).",
  runOnce: ({ tree }) => checkAppsDeclared(tree).findings,
};

export const sharedFilesNameNoAppCheck: Check<object, { appNames?: AppNamesOptions }> = {
  name: "checkSharedFilesNameNoApp",
  enforces: ["ARCH-26"],
  description:
    "No file outside apps/, and none in the kernel's directory, names a declared app in any case or separator style; docs/, doctrine-local/, .beads/, .actionspace/ and lockfiles are exempt, the kernel's identifier is not looked for, and any other path is allowed only with a reason.",
  runOnce: ({ tree, options }) => checkSharedFilesNameNoApp(tree, options.appNames ?? {}).findings,
};
