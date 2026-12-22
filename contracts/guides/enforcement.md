# Enforcement guide

> Tier 2 guide · Status: stable
> Governs: adding or changing a lint rule, CI gate, or codegen check
> Paths: `eslint.config.*`, `packages/conformance/**`

No human reads the code in this system, so a contract enforced only by review
is not enforced. A machine check catches what its pattern matches, forever, and
nothing else. **For every contract rule, ask whether a machine can check it; if
it can, build the check; if it cannot, say so.** This guide names only
protections that exist.

## How strong is a control

| Rung | Mechanism | Catches |
| --- | --- | --- |
| 1. Impossible | Type system, or no API to do the wrong thing | The violation cannot be expressed. |
| 2. Fails to build | Type error | Everything, immediately, locally. |
| 3. Fails CI | Lint rule, test, dependency graph rule | Everything, before merge. |
| 4. The director's word | A decision on a `WF-08` act, from the agent's summary | Nothing about facts. It decides; it does not verify. |
| 5. Written down | A contract rule, nothing else | What an agent remembers to check. |

Ask for rung 1 before writing a lint rule: making the authorization context the
only way to reach a database handle turns "do not bypass the pipeline" into a
type error. Most doctrine sits at rung 5.

## What enforces the doctrine today

**The gate is the required check** (`WF-18`). In this repository it runs on
every pull request into `main`, and each step runs the same root
`package.json` script a developer runs:

| Step | What it catches |
| --- | --- |
| `pnpm run lint` | Type errors in every package's `src/`, its `test/` tree (`tsconfig.test.json`) and the Storybook config; the lint rules, every one at `error` but a warn-first one (`WF-19a`), over `packages` and `templates`, plus `apps` in an adopting tree; the layer boundaries; broken structure or relative links, an excerpt not verbatim in the file its marker names, or a handoff or plan file (`PLAN-01a`), in the Markdown corpus (`check-docs`); an upgrade manifest that edits a released change file (`WF-29a`); the semver gate (`WF-29`); and an undated or expired suppression in `.gitleaks.toml`. Every run reads every file, so a branch and the base it merges into report the same findings. |
| `pnpm test` | Unit and integration tests, including the pack's checks ("Lint rule catalog"). |
| `pr-guards` (`packages/conformance/bin/pr-guards.mjs`) | The bypasses of a failing check ("Disables"), and the guards on how work is run over the tracked scripts, harness settings, release-age floor and migrations (`packages/conformance/src/workflow-guards.ts`). No guard reads a CI file: the adopter's own CI holds what a rule asks of it (`SCOPE-07`). |
| `pnpm run test:live` | Real authenticated queries and refusals against a digest-pinned PostgreSQL service; a skipped test or a missing required file fails closed. A golden set runs here (`runGoldenSet`): recall at ten under 0.90, a record expected first that is not, or one returned to a caller who may not see it fails it. |
| The canary | The packed release in a reference adopter (`test/canary/`): every package packed, the packs installed, and its tests run: lint, `checkRepository`, snapshot or unit test refusing an app with the change read, learning writes, erasure and a display, or an agent; bundle, desk's UI over its first-load ceiling (`DSN-28`); migrate, table or column grants a second migrate, run as a `NOCREATEROLE` deployer member of the owner role, changes or whole-table control grants (`DATA-05a`); hosts, with desk served twice against one kernel, a session refreshed on one copy and refused on the other; headers, changed response headers (`API-18`); focus, a pointer-focus ring (`DSN-29`). |
| Secret scan | A credential in any commit the pull request adds. |

Outside the required check:

- **The visual tier** (`packages/design-system/GUIDE.md` "The visual loop")
  is on demand: run it before a Carbon, font or Playwright upgrade and on
  interface-heavy work, and commit a baseline it updates deliberately. Its
  browser-free half, `packages/design-system/test/visual-baselines.test.ts`,
  runs in `pnpm test`.
- **Server-side branch protection** (`WF-10`) is
  configured on the forge and read back per `guides/platform-adapters.md` "Git forge",
  never assumed from a CI file.

**Registry snapshot** (`CAP-14`, `CAP-15`). An adopting app commits
`apps/<app>/capability-snapshot.json` and, beside it, the surface matrix. Two
tests read them. The app's copy of `templates/capability-snapshot.test.ts`
compares both to the live registry and holds each change that made a
capability more permissive since the merge base to an approval marker the
change adds to `apps/<app>/capability-approvals.json` (`ADOPTION.md` "Week 2+:
App #1"). The repository's one copy of
`templates/conformance.test.ts` runs `checkRepository`, which names no app:
every `apps/<app>` owes both files, a workspace entry (`ARCH-03`) and the
addendum headings with a recent restore (`DATA-19`, `DATA-18`), and passes the
attestation, visibility-option, surface-record, source-reach,
search-projection, search-declaration, migration and local-only script checks from its first commit. This repository has no `apps/`;
`packages/conformance/test/capability-snapshot.test.ts` is the reference
wiring over the invoice-approval registry.

**Automatic grants** (`AUTHZ-14`). `checkAutomaticGrantAddenda` runs in
`checkRepository` and holds the kernel's automatic grants to each app's
`SECURITY.md` "Automatic grants", both ways. It reads the declarations as the
kernel's composition passes them to `configureKernelIdentity`, handed in as
the `automaticGrants` option (the same imported list, never parsed out of
source), and each app's `SECURITY.md`; it reads no build or CI file. It
fails:

- a repository with a `kind: "kernel"` app that hands in no list (`[]` for
  grant-only), since a declaration it never sees would pass;
- a declaration the schema refuses, or one for an app with no directory;
- a declaration its app's section does not name, and a grant the section
  names that the kernel does not declare;
- a domain set or a `decided in` that differs from the declaration's;
- a section line naming no role, domains and `decided in`, and a section
  that says "None declared." beside a grant.

An app whose `SECURITY.md` has no "Automatic grants" section, or that has no
`SECURITY.md`, reads as grant-only, the same as "None declared.": it fails
only when the kernel declares a grant for it, never for the missing section
alone. A missing `SECURITY.md` is left to the check that reports an
unassessed app. It holds a threat-model control (nothing acts beyond what was
authorised), and it does not read whether the decision named holds the
agreement.

**No diff reading** (`WF-10`). No person reads every diff, so what must hold
on a security-sensitive path is a test or conformance check the required check
runs. A violation no check reaches merges unless its author caught it.

## What no check holds

Each check's own header lists what it misses, and a reviewer reads it there.
Why a listed rule has no check is its heading in the binding list
(`contracts/README.md` "Binding and advice"). What no single header owns:

- **Judgement only.** Whether a description carries the `SEC-08` warning and
  a handler wraps what it returns, beyond `checkSourceReach`'s list on
  `mcp`; how an app tells a wording gate from a recorded-fact check
  (`SEC-21`), which the adopting app's own test pins; whether user-visible
  copy follows the language rules, since nothing tells a user-visible
  string from an internal one; and the director's judgments ("What cannot
  be automated").
- **Rules the pipeline holds, past the pipeline** (`AUD-03`, `AUD-08`,
  `AUD-16`, `AUTHZ-04`, `AUTHZ-07`, and the listed `AUD-07`, `CAP-22`,
  `CAP-26`). The boundary keeps a surface on `invoke`, where the pipeline
  writes the row, and `auditRegistryDelta` refuses a dropped declaration.
  Nothing reads a handler for the version compare it declared, an app's own
  log line or cross-app header for a `correlation_id`, or a handler's own
  status on a visibility denial; a write with no `resource_id_path` audits
  its denials with no subject.
- **A check holds a rule whole.** Whether a check that names an id under
  the binding list's "No check yet" holds it whole is judged, not
  read.

## The price of a prose rule

- **A new prose rule cites two occurrences** of the fault it prevents,
  carries a check or the label "judgement only", and names the rule it
  replaces or says none exists. One in, one out.
- **No new rule id while an adopter is finishing an outcome.** Rule ideas
  and retro misses collect on one rule-ideas bead and are weighed between
  outcomes.
- **A rule text edit says whether its meaning changed.** A rewording appends
  the line `upgrade-manifest check` prints to `contracts/rewordings`, so
  departures citing the rule stay read; a meaning change lists the rule in
  its change file's `rule_meanings`, which names them for adopters to
  re-read.
- **Fix the template first.** When an agent gets something wrong, the
  template or reference implementation it copied is fixed before a rule is
  written.

## Lint rule catalog

Each rule lives in `packages/conformance/src/eslint/rules/` with its own
test; **the rule file's header is the authoritative account** of what it
catches and its known gaps. The table of every lint rule, boundary and check
with the rule ids it enforces (`meta.docs.enforces`, `BOUNDARY_ENFORCES`,
`CHECKS`), and its index by id, is generated and never committed:
`pnpm run build` writes `.actionspace/enforcement.md`, and an adopter runs
`pnpm exec enforcement-table .actionspace/enforcement.md`.

A rule only your app needs is written the same way and lives in your
repository until a second app needs it.

### Turning the pack on

```js
import conformance from "@yourfriendaaron/conformance/eslint";

export default [
  conformance.configs.recommended,
  conformance.configs.exportTypes,
  conformance.configs.reactHooks,
  {
    files: ["apps/crm/src/**"],
    rules: {
      "actionspace/visibility-declared": ["error", { resources: ["deal_room"] }],
    },
  },
];
```

An adopter installs `@yourfriendaaron/conformance` at an exact version
(README "Packages").

**`configs.exportTypes` is the stock rule
`@typescript-eslint/explicit-module-boundary-types`** at `error` over
TypeScript outside tests and stories (`ARCH-04`). The pack depends on the
plugin, so an adopter installs nothing for it; `@typescript-eslint/parser`,
which the configuration needs to read TypeScript at all, is the pack's peer.

**Every rule is `error`, but a warn-first one.** A warning is a finding nobody
acts on, so a rule at `warn` has silently dropped to rung 5. The one exception
(`WF-19a`) is bounded so it cannot drift there: an adopter sees a new rule's
findings for a release before they fail it, and the end is a known version.
`checkSeverityFloor` reads the `goes_red` entries of the installed contracts'
manifests for those ids and exempts exactly them below their `error`, less the
few that already held at error before a manifest named them for a widening
(`warnFirstExempt`). It fails any other pack rule
below `error` in a resolved configuration, and any rule passed as
`qualifiedRules`: the react-hooks rules, over the files `configs.reactHooks`
covers (a tree that moves its `ui` layer builds it with
`reactHooksConfig(layout)`).
`packages/conformance/test/severity.test.ts` runs it over every file ESLint
lints here, which catches a per-directory override. It cannot see an `ignores`
entry, so **every `ignores` entry carries its reason in a comment beside it**
("Disables"); this repository ignores build output and the test fixtures,
which violate the rules on purpose.

**One test runs the pack's checks over every app:** copy
`templates/conformance.test.ts` to `test/conformance.test.ts` at the
repository root. It reads the `visibility-declared` option from the resolved
lint configuration and fails a resource type the snapshot declares
visibility for that the option does not register (`CAP-19`).

**An option is not a demotion.** Where a rule matches something other than what
it looks for (a test-local `define` shadow, a test that mounts the REST
adapter, the live tier's config accessor), `eslint.config.js` tells the rule
what the name or path is, at `error`, with the reason beside the option. The
residue is zero. Where a rule genuinely does not apply, use a disable
("Disables").

**The rules read one layout.** Which app a file belongs to, which layer
(surface, capability, domain, connector, job, db, ui) and whether it is a test
come from `classify` in `packages/conformance/src/eslint/layout.ts`, built on
the `STACK.md` layout. A tree laid out differently moves it once, for every
rule, in the shared setting `settings: { actionspace: { layout: { … } } }` of
the lint configuration. A rule's own path option (`surfaces`, `connectors`,
`tests`, …) replaces that answer for that rule alone: the escape hatch the
options above use. Like `classify`, every path glob a rule matches, against
the linted file or an import it resolves, reads the path below the ESLint
working directory (`matchesFile`), so a checkout under a directory a glob
names (`.worktrees/sign-connector`) is not inside it.

**Some rules report nothing until an app has the paths or configuration they
read**, which is correct: `visibility-declared` waits for a registered
visibility-bearing resource (`SEC-11` forbids the ceremony otherwise), and
`no-arbitrary-style-value`, `no-carbon-primitive-token` and `require-noindex`
read interface paths.

### Writing a rule

- **Put the why at the top of the rule file:** what it catches, what it
  deliberately does not, and the incident behind it. A rule with no rationale
  gets disabled rather than understood.
- **State the known gaps.** Most rules match on shape and miss a violation
  wearing an innocent name (an id assigned to `label` three files earlier).
- **Add a rule where the correct pattern is the minority one.** An agent reads
  cold and reaches for the most common pattern in its training;
  `no-foreign-framework-idiom` and `no-framework-import-below-surfaces` exist
  for that reason alone. A rule beats hoping the contract is remembered
  wherever the chosen convention is globally rare.
- **A check a tool can satisfy names its fix, or applies it.** A
  generated-file failure prints the exact regenerate command, so no agent
  loops on regenerate-then-retry.

## Layer boundaries

The lint rules read one file at a time; `ARCH-01` is a statement about a
graph (`surfaces → capabilities → domain → persistence`). The forbidden arrows
ship as a dependency-cruiser ruleset from `@yourfriendaaron/conformance/boundaries`,
resolved like the lint pack, and are listed in the generated table ("Lint rule
catalog"). `packages/conformance/test/boundaries.test.ts` runs every rule
against fixture trees under `packages/conformance/test/fixtures/boundaries/`:
a violating tree, a cycle, a renamed-layout tree, and a clean tree drawing the
permitted arrows that must report nothing (a ruleset that cannot pass fails
every correct app). It fails if any rule goes unfired.

**Why a second mechanism.** Most arrows have no lint rule: the import looks
unremarkable and only its direction is wrong. Where a lint rule exists, it
reads the typed specifier and this reads the resolved edge, which differs for an
alias (`@crm/db`) and for a dependency one level down (`apps/billing` →
`packages/shared` → `apps/crm`, caught by `no-package-to-app`). The domain
arrows are the source half of one-app-many-domains; the grant half is the
domain-bound connection role in `DATA-05`.

### Turning the boundaries on

```js
// .dependency-cruiser.js
import { layerBoundaries } from "@yourfriendaaron/conformance/boundaries";

export default layerBoundaries();
```

`layerBoundaries()` takes the layer paths as an argument, so renamed
directories are configuration, not a fork. Every rule is `error`. This
repository's own `.dependency-cruiser.js` adds an `exclude` for build output
and test fixtures.

### What the boundaries deliberately do not catch

- **A path through the graph.** Rules match direct edges, so a non-layer module
  launders an arrow (surface → `src/lib/helper.ts` → `src/db/`). Reachability
  matching cannot tell that from a surface reaching the domain through a
  capability. Do not re-propose it.
- **An unresolved edge.** A computed dynamic `import()` matches nothing; compose
  dependency-cruiser's `not-to-unresolvable`.
- **Runtime reach-around.** Shelling out or opening a connection draws no edge.
- **A tree without domain directories.** A flat tree draws no arrow, and any
  directory at `<layer>/<domain>/` reads as a domain.

## Disables

**Every disable directive carries its justification after `--` or in a
comment on the line above it.** `pr-guards` runs two guards over a pull
request, each citing its rule:

- `checkSuppressions` fails an added ESLint disable directive with no reason.
- `checkLintConfig` fails an `eslint.config.*` edit that sets a pack rule
  below `error`, adds an `ignores` entry or a rule option with no comment
  beside it, or drops the recommended config.

Their header (`packages/conformance/src/bypass.ts`) lists what each misses.

Before disabling, ask whether the canonical pattern is inapplicable or
merely inconvenient; usually the second. When the first, the contract needs an
amendment, the director's call, not a comment.

## What cannot be automated

A step belongs here only when an agent cannot perform it, never because a human
ought to check something:

- Whether a threat-model change is warranted.
- Whether a new app should exist.
- Whether a scope's granularity is right.
- Whether an interface is any good: a click-through on a rendered screen, never
  a read of a diff.

Whether a deferral's reverse trigger has fired is checkable:
`guides/architecture.md` "What we explicitly defer" names a reverse trigger, and an agent tests
each one and reports which hold. What to do about a fired trigger is the
director's decision.

## Mechanisms beyond the lint pack

Strongest first, with what each does not reach.

### Unrepresentable-by-construction

In `@yourfriendaaron/capability` (rung 1). `define()` requires
`required_scope` in the type and validates it at module load, and the
registered value carries no `handler` at type or runtime level; the handler
reader is absent from the entry point and every public subpath. The `Invoke`
from `createInvoker()` is the only public execution path and owns
authorization, both schema parses, the handler call, and the audit write in one
pipeline; every surface adapter projects registered descriptors through it. The
boundary is the module system, not a sandbox: code inside the package can
import the reader, and an author can keep the literal passed to `define()`.
The layer boundaries are defense in depth.

### Runtime refusal

In `@yourfriendaaron/capability`. `define()` refuses an incomplete descriptor at
module load, before registration reads its name, and an input string, array
or upload with no upper bound (`SEC-23`). The invoker checks that it
received the exact object `define()` registered before scope, admission, audit
or transaction work, so a cast, a raw or copied descriptor, or a JavaScript
caller fails there. This catches what the lint rule cannot: a dynamically
assembled descriptor, a computed empty scope, a value forged after type
checking. Whether a non-empty computed scope belongs to the app's own scope
enum is the app's type to enforce.

### The conformance pack as the register

Every mechanical doctrine rule is a lint rule, boundary rule or check in
`packages/conformance/`, with its test and its cited IDs (`meta.docs.enforces`,
`BOUNDARY_ENFORCES`, `CHECKS`); the generated table ("Lint rule catalog") is
those three and nothing else. **When a rule goes into a contract and a
machine can check it, it lands in the pack in the same change**, with its
test and its citations. Checks outside the pack (gitleaks,
typecheck, the test runs) are inventoried in prose only. A test alone holds `ERR-06` (`packages/capability/test/`) and
`JWT-09` (`packages/conformance/test/wire-shapes.test.ts`).

### Reference implementations

Each pattern has one worked example under `packages/capability/src/examples/`, indexed by
`templates/reference-implementations.md`. Their stores and ciphers are test
doubles and prove no isolation or encryption strength.

### Just-in-time doctrine

Delivery, not enforcement (`contracts/README.md` "How a contract reaches
you"): nothing proves the agent followed what it read.
