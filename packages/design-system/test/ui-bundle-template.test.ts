/**
 * `templates/ui-bundle.test.ts` run as an adopter runs it (`DSN-28`): copied
 * into a fixture repository's `apps/web/test/`, beside a small app, its
 * `EAGER_JS_GZIP_BYTES` ceiling filled in,
 * under its own vitest process. Each app is built twice over: with the
 * template's vite default, and with its esbuild example in place of it (one
 * eager `app.js`, the lazy page a dynamic chunk). The entry carries
 * development-only code heavier than the ceiling, as React's development
 * runtime is: a process.env.NODE_ENV branch and, on vite, an
 * `import.meta.env.DEV` branch and JSX over a stubbed React whose development
 * runtime is that heavy too. So an app passes only when the template builds
 * for production under vitest's NODE_ENV "test". The app within its ceiling
 * passes both assertions; the same app under a ceiling it exceeds fails the
 * budget alone; and with its lazy page also imported statically it fails the
 * chunk assertion alone.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const ROOT = join(PACKAGE, "..", "..");
const BUDGET_TEST = "holds the first-load JavaScript, gzipped at level 9, under EAGER_JS_GZIP_BYTES (DSN-28)";
const CHUNK_TEST = "keeps each lazy page in its own chunk (DSN-28)";
const VITE_DEFAULT = "// The vite default:";
const ESBUILD_EXAMPLE = "// An app on esbuild, with one eager app.js and a chunk per lazy page:";
const BUILD_END = "// end of the build step";

interface Report {
  testResults: { name: string; assertionResults: { title: string; status: string }[] }[];
}

type Bundler = "vite" | "esbuild";

/** Incompressible text gzipping to well over the 10000-byte ceiling: present in the first load only from a development build. */
const DEVELOPMENT_ONLY = Array.from({ length: 4000 }, (_, index) => ((index * 2654435761) >>> 0).toString(16)).join("");

// The real path: vitest reports files by it, and the temporary directory can sit behind a link (/var on macOS).
const work = realpathSync(mkdtempSync(join(tmpdir(), "ui-bundle-template-")));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The template with its esbuild example in place of the vite default, as an esbuild adopter fills it in. */
function esbuildTemplate(template: string): string {
  const start = template.indexOf(VITE_DEFAULT);
  const example = template.indexOf(ESBUILD_EXAMPLE);
  const end = template.indexOf(BUILD_END);
  expect([start, example, end].every((index) => index !== -1), "the template's build step markers").toBe(true);
  const uncommented = template
    .slice(example + ESBUILD_EXAMPLE.length, end)
    .split("\n")
    .map((line) => line.replace(/^\/\/ ?/, ""))
    .join("\n");
  return `${template.slice(0, start)}${uncommented}${template.slice(end)}`;
}

/** One fixture repository: its bundler, its ceiling, and whether the entry also imports the lazy page statically. */
function repository(name: string, bundler: Bundler, ceiling: number, eagerPage: boolean): void {
  const repo = join(work, name);
  const app = join(repo, "apps", "web");
  const entry =
    `${eagerPage ? `import { settings } from "./pages/settings.tsx";\nconsole.log(settings);\n` : ""}` +
    `import { greeting } from "./shared.ts";\n` +
    `document.body.append(greeting("you"));\n` +
    `console.log(<b>{greeting("JSX")}</b>);\n` +
    `if (process.env.NODE_ENV !== "production") console.log(${JSON.stringify(DEVELOPMENT_ONLY)});\n` +
    `${bundler === "vite" ? `if (import.meta.env.DEV) console.log(${JSON.stringify(DEVELOPMENT_ONLY)}.slice(1));\n` : ""}` +
    `document.addEventListener("click", () => void import("./pages/settings.tsx"));\n`;
  if (bundler === "vite") {
    write(join(app, "vite.config.ts"), `export default { root: new URL(".", import.meta.url).pathname };\n`);
    write(
      join(app, "index.html"),
      `<!doctype html>\n<html lang="en"><head><title>Web</title></head><body><script type="module" src="./src/main.tsx"></script></body></html>\n`,
    );
    write(join(app, "src", "main.tsx"), entry);
    // React's two JSX runtimes, stubbed: the development one as heavy as the real one is beside it.
    write(join(app, "node_modules", "react", "package.json"), `{ "name": "react", "type": "module" }\n`);
    write(join(app, "node_modules", "react", "jsx-runtime.js"), `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "f";\n`);
    write(
      join(app, "node_modules", "react", "jsx-dev-runtime.js"),
      `export const jsxDEV = (type, props) => ({ type, props, dev: ${JSON.stringify(DEVELOPMENT_ONLY)}.slice(2) }); export const Fragment = "f";\n`,
    );
  } else {
    write(join(app, "src", "app.tsx"), entry);
  }
  write(join(app, "src", "shared.ts"), `export const greeting = (who: string): string => "Hello, " + who;\n`);
  // A page of some weight, so it would show in the first load if it were there; it shares a module with the entry.
  write(
    join(app, "src", "pages", "settings.tsx"),
    `import { greeting } from "../shared.ts";\n` +
      `export const settings = [greeting("settings"), ...${JSON.stringify(Array.from({ length: 200 }, (_, index) => `setting ${String(index)}`))}];\n`,
  );
  const template = readFileSync(join(ROOT, "templates", "ui-bundle.test.ts"), "utf8").replace(/^const EAGER_JS_GZIP_BYTES = .*$/m, `const EAGER_JS_GZIP_BYTES = ${String(ceiling)};`);
  expect(template, "the template's ceiling line").toContain(`const EAGER_JS_GZIP_BYTES = ${String(ceiling)};`);
  write(join(app, "test", "ui-bundle.test.ts"), bundler === "vite" ? template : esbuildTemplate(template));
}

/** Every fixture under one vitest process, `vite`, `esbuild` and the design system's testing entry resolved to the workspace's own. */
function run(): Map<string, Map<string, string>> {
  const viteDirectory = realpathSync(join(PACKAGE, "node_modules", "vite"));
  const alias = {
    vite: join(viteDirectory, "dist", "node", "index.js"),
    esbuild: join(realpathSync(join(PACKAGE, "node_modules", "esbuild")), "lib", "main.js"),
    "@yourfriendaaron/design-system/testing": join(PACKAGE, "src", "testing", "index.ts"),
  };
  const config = join(work, "vitest.config.mjs");
  writeFileSync(
    config,
    `export default ${JSON.stringify({ resolve: { alias }, test: { include: ["*/apps/web/test/*.test.ts"], maxWorkers: 1, testTimeout: 60_000 } })};\n`,
  );
  const out = join(work, "report.json");
  spawnSync(
    process.execPath,
    [join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--root", work, "--config", config, "--reporter=json", `--outputFile=${out}`],
    { cwd: work, encoding: "utf8", timeout: 170_000 },
  );
  const report = JSON.parse(readFileSync(out, "utf8")) as Report;
  return new Map(
    report.testResults.map((file) => [
      file.name.slice(work.length + 1).split("/")[0] ?? "",
      new Map(file.assertionResults.map((test) => [test.title, test.status])),
    ]),
  );
}

describe("the ui-bundle template over an adopter's built app (DSN-28)", () => {
  let results = new Map<string, Map<string, string>>();
  beforeAll(() => {
    for (const bundler of ["vite", "esbuild"] as const) {
      repository(`${bundler}-within`, bundler, 10_000, false);
      repository(`${bundler}-over`, bundler, 50, false);
      repository(`${bundler}-eager-page`, bundler, 10_000, true);
    }
    results = run();
  }, 180_000);

  describe.each(["vite", "esbuild"])("built with %s", (bundler) => {
    it("passes an app whose first load is within its ceiling and whose page is lazy", () => {
      expect(Object.fromEntries(results.get(`${bundler}-within`) ?? [])).toEqual({ [BUDGET_TEST]: "passed", [CHUNK_TEST]: "passed" });
    });

    it("fails the budget alone when the first load exceeds the ceiling", () => {
      expect(Object.fromEntries(results.get(`${bundler}-over`) ?? [])).toEqual({ [BUDGET_TEST]: "failed", [CHUNK_TEST]: "passed" });
    });

    it("fails the chunk assertion alone when the lazy page is also imported statically", () => {
      expect(Object.fromEntries(results.get(`${bundler}-eager-page`) ?? [])).toEqual({ [BUDGET_TEST]: "passed", [CHUNK_TEST]: "failed" });
    });
  });
});
