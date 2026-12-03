// Lets a separate worker process (the SIGKILL test's) run this repository's
// TypeScript sources as vitest does: `@yourfriendaaron/capability` resolves to
// its source, a `.js` import from a `.ts` file to the `.ts` beside it, and
// each `.ts` or `.tsx` file is transpiled by the TypeScript the root already installs
// (Node's own type stripping refuses parameter properties). Test-only.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const capabilityIndex = new URL("../../../capability/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@yourfriendaaron/capability") return { url: capabilityIndex, shortCircuit: true };
    if (specifier.startsWith(".") && specifier.endsWith(".js") && (context.parentURL?.endsWith(".ts") || context.parentURL?.endsWith(".tsx"))) {
      const source = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(fileURLToPath(source))) return { url: source.href, shortCircuit: true };
      // The kernel's server-rendered pages are `.tsx`.
      const tsx = new URL(specifier.replace(/\.js$/, ".tsx"), context.parentURL);
      if (existsSync(fileURLToPath(tsx))) return { url: tsx.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !(url.endsWith(".ts") || url.endsWith(".tsx"))) return next(url, context);
    const fileName = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(fileName, "utf8"), {
      fileName,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, verbatimModuleSyntax: true, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
