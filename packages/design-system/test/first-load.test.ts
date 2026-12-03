/**
 * `firstLoad` over minified built files (`DSN-28`): the import scan reads a
 * declaration wherever a minifier writes one, and never reads `import` or
 * `export` inside a bundled dependency's string as a declaration.
 */
import { describe, expect, it } from "vitest";
import { firstLoad } from "../src/testing/bundle.js";

function measure(built: Record<string, string>) {
  return firstLoad({ files: Object.keys(built), entries: ["app.js"], read: (file) => built[file] ?? "" });
}

describe("firstLoad's import scan", () => {
  it("does not read Carbon Charts' minified remote-css counter as an import", () => {
    const load = measure({
      "app.js": 'function c(t){let l=0;for(const s of t)s==="@import"?l+=1:s==="}"&&(l-=1);return l}export{c};',
    });
    expect(load.foreign).toEqual([]);
    expect(load.eager).toEqual(["app.js"]);
  });

  it("does not read import or export inside a quoted string as a declaration", () => {
    const load = measure({
      "app.js": `const a="import'./x.js'",b='export*from"./y.js"',d=\`@import"./z.css"\`;export{a,b,d};`,
    });
    expect(load.foreign).toEqual([]);
  });

  it("reads every declaration a minifier writes", () => {
    const load = measure({
      "app.js": 'import"./a.js";const x=1;import{b}from"./b.js";function f(){}import*as c from"./c.js"\nexport{d}from"./d.js";export*from"./e.js";/*! license */import"./f.js";',
      "a.js": "",
      "b.js": "export const b=1;",
      "c.js": "",
      "d.js": "",
      "e.js": "",
      "f.js": "",
    });
    expect(load.foreign).toEqual([]);
    expect(load.eager).toEqual(["app.js", "a.js", "b.js", "c.js", "d.js", "e.js", "f.js"]);
  });

  it("reads an import() after any operator as lazy, and not one inside a string", () => {
    const load = measure({
      "app.js": 'const p=()=>import("./page.js"),q=!0&&import("./other.js"),s="@import(\'./no.js\')";',
      "page.js": "",
      "other.js": "",
      "no.js": "",
    });
    expect(load.eager).toEqual(["app.js"]);
    expect(load.lazy).toEqual(["page.js", "other.js"]);
  });
});
