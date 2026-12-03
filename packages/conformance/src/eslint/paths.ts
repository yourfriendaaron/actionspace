/**
 * Path matching for rule options. Where a file sits in the layout is
 * `layout.ts`'s answer; a glob here is a rule's own option. The glob matcher
 * is hand-rolled (`**`, `*`, `?`) so adopters take no dependency (`WF-08`).
 */

export function posixPath(filename: string): string {
  return filename.replace(/\\/g, "/");
}

/** Anchored at both ends. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` also matches zero directories, so `**/ui/**` matches `ui/a.tsx`.
        // It swallows whole segments only, so `docs-src` is not `src`; the
        // leading spelling admits the `/` of an absolute path.
        if (glob[i + 2] === "/") {
          out += i === 0 ? "(?:^|/)(?:[^/]+/)*" : glob[i - 1] === "/" ? "(?:[^/]+/)*" : "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch !== undefined && "\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * A specifier or an already-relative path against globs, suffix-matched too,
 * so an app-relative pattern matches a deeper path. A rule matches the linted
 * file or an import resolved from it with `matchesFile` (`layout.ts`), which
 * reads it below the repository first.
 */
export function matchesAny(filename: string, globs: readonly string[]): boolean {
  const path = posixPath(filename);
  return globs.some((glob) => {
    const re = globToRegExp(glob);
    if (re.test(path)) return true;
    if (glob.startsWith("**/")) return false;
    return globToRegExp(`**/${glob}`).test(path);
  });
}

export function resolveImport(filename: string, source: string): string {
  const from = posixPath(filename).split("/").slice(0, -1);
  for (const part of source.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") from.pop();
    else from.push(part);
  }
  return from.join("/");
}

/** A relative specifier resolved against the importing file; a bare package as is. */
export function importTarget(filename: string, source: string): string {
  return source.startsWith(".") ? resolveImport(filename, source) : source;
}
