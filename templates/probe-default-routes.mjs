#!/usr/bin/env node
// Probe the routes a framework and host serve by default, unauthenticated,
// against a deployed base URL. Copy to scripts/ in the adopting repository.
//
//   node probe-default-routes.mjs <base-url> <paths-file>
//
// Doctrine: contracts/guides/security.md "Routes the framework and host serve
// by default". The paths file lists one path per line (blank lines and `#`
// comments ignored); fill it from the "Default routes to probe" row of
// contracts/guides/platform-adapters.md "Hosting platform".
//
// Every path must answer 401, 403 or 404. Anything else fails, including a
// connection error: a probe that could not reach the host proved nothing.
// Redirects are not followed. When an identity-aware proxy fronts the host and
// answers with a redirect to its sign-in page, set PROBE_SIGNIN_PREFIX to that
// page's URL prefix and a 3xx whose Location starts with it passes too. The
// prefix is an http(s) origin plus a path ending in `/`, so
// `https://login.acme.test` cannot also pass `https://login.acme.test.evil.example`.
//
// No credentials are sent: fetch sends no cookie and no Authorization header.
//
// Exit 0 when every path is refused, 1 when one is reachable, 2 on a usage error.

import { readFileSync } from "node:fs";

const usage = "usage: node probe-default-routes.mjs <base-url> <paths-file>";
const die = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(2);
};

const [baseArg, pathsFile] = process.argv.slice(2);
if (baseArg === undefined || pathsFile === undefined) die(usage);
const base = baseArg.replace(/\/$/, "");
const signin = process.env.PROBE_SIGNIN_PREFIX ?? "";
if (signin !== "" && !/^https?:\/\/[^/?#]+\/(?:[^?#]*\/)?$/.test(signin)) {
  die(`probe: PROBE_SIGNIN_PREFIX must be an http(s) origin and a path ending in /; got ${signin}`);
}
let text;
try {
  text = readFileSync(pathsFile, "utf8");
} catch {
  die(`probe: cannot read ${pathsFile}`);
}

let probed = 0;
let bad = 0;
for (const line of text.split("\n")) {
  let path = line.replace(/#.*/, "").replace(/\s/g, "");
  if (path === "") continue;
  if (!path.startsWith("/")) path = `/${path}`;
  probed += 1;
  let code = 0;
  let location = "";
  try {
    const answer = await fetch(`${base}${path}`, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    code = answer.status;
    location = answer.headers.get("location") ?? "";
  } catch {
    code = 0;
  }
  if (code === 401 || code === 403 || code === 404) console.log(`ok    ${String(code)} ${path}`);
  else if (code >= 300 && code < 400 && signin !== "" && location.startsWith(signin)) console.log(`ok    ${String(code)} ${path} -> sign-in`);
  else {
    bad += 1;
    if (code >= 300 && code < 400) console.log(`FAIL  ${String(code)} ${path} -> ${location || "<no Location>"}`);
    else console.log(`FAIL  ${String(code).padStart(3, "0")} ${path}`);
  }
}

if (probed === 0) die(`probe: ${pathsFile} lists no paths; an empty probe proves nothing`);
if (bad > 0) {
  process.stderr.write(`probe: ${String(bad)} of ${String(probed)} default routes are reachable without credentials on ${base}\n`);
  process.exit(1);
}
console.log(`probe: all ${String(probed)} default routes refused without credentials on ${base}`);
