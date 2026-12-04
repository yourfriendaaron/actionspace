# Adoption

> Order of operations. The sequence matters more than any single choice,
> because three of these steps are cheap now and very expensive later.

## The three inversions that cost the most

1. **An app before the threat model.** Every deferred security rule hangs off
   `contracts/guides/security.md` "Threat model: write yours first". Without
   it an agent cannot tell which rules bind. First: an afternoon. Retrofit: a
   security audit.
2. **An app before the kernel.** An app with its own login grows its own
   session shape, token issuance and idea of the user; unifying later migrates
   every app's identity and audit attribution in production. First: a week.
   Retrofit: a quarter per app.
3. **Surfaces before the capability layer.** A UI now and an API and agent
   tools "later" is three implementations of every operation. Retrofit:
   `STACK.md` "Migrating an existing fused app".

---

## Day 0: Doctrine (about a week, no code)

**Preflight the target repository, then write the intake.** Read the
target first and change nothing; both a new and an existing repository are in
scope.

| Look for | Consequence if found |
| --- | --- |
| An existing `AGENTS.md` or another harness's instruction file | Two rule files, and which wins is a harness accident. Merge them deliberately; the load check passes while the old file still contradicts the new one. |
| An existing auth surface | The kernel is a migration, not a greenfield build. **Director's call.** |
| Existing decision records | Number the adopter's first decision from the next free slot in `docs/adr/` and say so. |

Every Day 0 file is written in a setup worktree. An empty repository first
takes its root commit in the primary:
`git commit --allow-empty -m root`, `git push -u origin <base>`, then
`git worktree add <root>/setup -b setup origin/<base>`, where `<root>` is
`.claude/worktrees` under Claude Code and `.worktrees` under any other
harness; ignore both in `.gitignore`.

Then write `ADOPTION-MANIFEST.md` at the target's root from
`templates/adoption-manifest.template.md`. Part 1 is the intake: the vendors,
the threat-model answers, the placeholder values, the first scopes, the local
port block (each app's `local.port` in its `app.json` comes from it), app #1's domain, and who holds the director role. The threat
model, the platform adapter, the scope vocabulary and the placeholders are
written from it; each step from the install on records into Part 2. **Ask the
director for all of it in one message** (`PLAN-10`).

**Install the packages and write what your tree holds.** Adoption is a
dependency: the adopting repository installs the published
`@yourfriendaaron/*` packages at one exact version and moves up by a version
bump ("Moving up"). It carries no copy of the doctrine or of the package
sources: a new repository starts empty, not from GitHub's "Use this template".

| Package | Carries | Depended on by |
| --- | --- | --- |
| `@yourfriendaaron/contracts` | The doctrine set (`contracts/`), `templates/`, and the `check-docs` bin | The root, as a development dependency |
| `@yourfriendaaron/capability` | The capability runtime | Each app |
| `@yourfriendaaron/runtime-pg` | The shared PostgreSQL side and its migrations | Each app |
| `@yourfriendaaron/conformance` | The lint rules, wire-shape schemas, snapshot classifier and layer boundaries | The root and each app, as a development dependency |
| `@yourfriendaaron/design-system` | The Carbon peer floor, theme seam, fonts and gap components | Each app with an interface |
| `@yourfriendaaron/dev-stack` | The local real stack's one command and local-only guard, and a seeded stand-in's identity provider and seed runner | The root, as a development dependency only |

From here on, `contracts/<path>` and `templates/<path>` name files of the
installed package, under `node_modules/@yourfriendaaron/contracts/`. They are
read there and never edited: an amendment is a change in this repository that
reaches you as a new version. The root documents (`PHILOSOPHY.md`, `STACK.md`,
`OPERATIONS.md`, this file) and the decision records (`docs/adr/`) are read in
this repository; the package does not carry them.

**Registry.** The packages are on GitHub Packages. `.npmrc` maps the scope and
holds no credential:

```ini
@yourfriendaaron:registry=https://npm.pkg.github.com
```

pnpm expands environment variables in a user-level npmrc but not in a
repository's own, so each machine's `~/.npmrc` carries one line that names the
token (a `read:packages` credential) without holding it; with the variable
unset, every pnpm command but a registry fetch still works. CI's
`actions/setup-node` with `registry-url` writes the same line from the run's
token.

```ini
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN:-}
```

```sh
NODE_AUTH_TOKEN=$(gh auth token) pnpm install --frozen-lockfile
```

**Grant the repository read access to each package.** Each private package
holds its own "Manage Actions access" list, which starts with the publishing
repository alone. For every `@yourfriendaaron` package the repository
installs, add the repository with Read in the package's settings; GitHub has
no API for it. Until then CI fails that package's install with 403
Forbidden, while a local install with a personal token works. Do it again
for a package the repository starts to install later.

Pin every `@yourfriendaaron/*` dependency exactly, all at the same version.
`pnpm-workspace.yaml` exempts `@yourfriendaaron/*` from `minimumReleaseAge`
(`minimumReleaseAgeExclude`), and `renovate.json` does the same in a package
rule, carries the scope line as `npmrc` and reads the registry token from a
Renovate secret in `hostRules`.

**What you write, because it must be a file in your tree.** Start each from
this repository's file of the same name and own it from then on:

- **Instructions:** `AGENTS.md`. In it, rewrite the opening paragraph for your repository, say that the doctrine is
  the installed package and that `doctrine-local/` governs where it differs,
  and replace this repository's script and branch names where yours differ;
  keep the glossary pointer, the index import, the goal, the limits and the
  tie-break. A line
  earns its place there only if an agent would do the wrong thing without it
  on a task unrelated to its subject.
- **Build scaffolding:** `package.json`, `pnpm-workspace.yaml`,
  `tsconfig.json`, `tsconfig.base.json`, `tsconfig.test.json`,
  `vitest.config.ts`, `eslint.config.js`, `.dependency-cruiser.js`,
  `.gitignore`, `.gitleaks.toml`, `.nvmrc`. The workspace members are your
  `apps/*` and any shared package you author under `packages/*`.
- **Your CI**, on the forge and runner you choose, holding the required
  check (see "Protect `main` and require the check"), and `renovate.json`.
- **Harness wiring:** `.claude/settings.json`, `.codex/config.toml`.
- **Your own documents:** `ADOPTION-MANIFEST.md` ("Preflight the target
  repository, then write the intake") and `doctrine-local/` ("Write your
  threat model", "Write your platform adapter").
  `ADOPTION-MANIFEST.md` "Local documents" lists each local document and the
  packaged text it stands in for; where the two disagree, the local one
  governs. A difference from the core is stated only in
  `doctrine-local/departures.md`, one heading each, citing its rule by id
  and carrying its `Upstream:` line (`contracts/README.md` "Departures");
  `check-docs` resolves those ids and headings. Its `ADOPTION-MANIFEST.md`
  Departures row names the heading. Your own decisions start at `0001` in
  `docs/adr/`.

**Skills.** Link the nine `flow-*` skills, `adopt`, `capability` and
`new-app` from the installed package into your skills directory
(`templates/skills/README.md`). A note of your own for one of them goes in
`doctrine-local/`, never in the linked file.

**Routing.** A `routing` script,
`check-docs --emit-routing .actionspace/contract-index.md`, runs before
`typecheck` and at `SessionStart`, beside
`pnpm exec enforcement-table .actionspace/enforcement.md`, which writes what
each lint rule and check enforces. `.gitignore` lists `.actionspace` and
`AGENTS.md` carries the line `@.actionspace/contract-index.md`.

**Plan wiring.** In the setup worktree, never the primary, run
`bd init --prefix <prefix> --skip-agents --skip-hooks --non-interactive`,
`bd config set metrics.disabled true`,
`bd config set status.custom "unverified:frozen"` (without it bd refuses the
`unverified` status a `live` or `pass` bead takes), then `bd dolt push` and `bd sync`.
At bd 1.3 the workspace is the primary's `.beads/` and nothing is committed
("Costs and traps" in `contracts/guides/plan-tracking.md`): copy `.beads/.gitignore`, `README.md` and `metadata.json` from there
into the worktree's `.beads/` and overwrite the README with the pointer file.
`.beads/config.yaml` holds the clone's own remote URL and stays untracked:
`.gitignore` lists it. Track `.beads/PRIME.md` as a symlink to the installed
`templates/beads/PRIME.md`, so an upgrade carries it. The same commit, never an earlier
one, gives the tracked `.claude/settings.json` the `SessionStart` hook (`bd prime`) and
`"autoMemoryEnabled": false` (`contracts/guides/plan-tracking.md` "Setup");
move each still-true fact in any Claude Code project memory into the
committed document that governs its area, and delete its directories. Leave `focus` unselected until the director selects an
outcome; reconcile any existing open beads against their specs first. Once
the setup branch has merged, delete the primary's three copies and `git pull`
there.

**Make your harness load `AGENTS.md`.** Get this wrong and no rule loads,
silently. **Then check the load**, before anything else:

- Read the harness's own context report (`/context` on Claude Code) and confirm
  the bootstrap file is listed and `AGENTS.md`'s rules and index are in it.
- Ask the agent to quote a rule from `contracts/security.md` without opening
  it. It should not be able to: nothing but the bootstrap is preloaded.

**Aim the lint pack at your tree.** `eslint.config.js` and
`.dependency-cruiser.js` import `@yourfriendaaron/conformance` by name, and
the `lint` script in `package.json` runs both. **Scoping the pack to one tree
removes every rule from everything else without saying so**, and a file no
flat-config `files` block matches gets no parser and no rules. Use the shape
`contracts/guides/enforcement.md` "Turning the pack on" prints, keep parser
coverage at least as wide as rule scope, and name every extension you lint.

**Connect the repository checks.** Copy
`node_modules/@yourfriendaaron/contracts/templates/conformance.test.ts` to
`test/conformance.test.ts` and add it to the test runner's `include`: it runs
the pack's snapshot, migration, source and local-only script checks over
every `apps/<app>`.

**Guard the bypasses.** After the unit tests, the required check runs
`pnpm exec pr-guards --base <base sha> --head <head sha>`, which fails a
suppression with no reason and a lint-config exemption
(`contracts/guides/enforcement.md` "Disables").

**Check your citations.** `pnpm exec check-docs` resolves the rule IDs,
`contracts/` citations and headings in your root Markdown, `docs/` and
`doctrine-local/` against the installed doctrine. Make it the last step of
`lint`, so the gate runs it on every pull request.
A decision record's `contracts/` and heading citations are not resolved; its
rule IDs still are.

Finished evidence that cites by section number is exempted by path, never
rewritten. In `doctrine-local/departures.md` under `## Finished evidence`,
each top-level list item opens with a backticked file or directory under
`docs/`, then its reason:

```markdown
- `docs/research/`: the notes the decision records cite, closed with the study.
```

`check-docs` skips only its position check there. An entry with no reason,
outside `docs/`, inside `docs/adr/`, or covering no checked Markdown file is
a finding. An entry lands
in its own pull request ahead of the files it covers (`WF-19`); `pr-guards`
fails one added with no reason.

**Write your threat model** in `doctrine-local/threat-model.md`, from
`ADOPTION-MANIFEST.md` "The threat model". It stands in for
`contracts/guides/security.md` "Threat model: write yours first", the
reference model. The questions:

- Who are the users, and how many? Are they all trusted?
- Is any user adversarial or external? Any anonymous surface?
- What is the most sensitive class of data the system will hold?
- Does any app need differential *within-app* access, or does every signed-in
  user see everything that app holds?
- What is the blast radius of one compromised employee account?

The last two decide whether much of the set binds you or sits deferred. Prompt
injection through ingested content and the authoring agent's own environment
are threats whatever the answers
(`PHILOSOPHY.md` "Security calibrated to a stated threat model",
`contracts/guides/agent-environment.md`).

**Write your platform adapter** in `doctrine-local/platform-adapters.md`, from
`ADOPTION-MANIFEST.md` "The five vendors": git forge, hosting platform,
database host, identity provider, CI system. Numbers, not adjectives. Keep the
headings of `contracts/guides/platform-adapters.md`, the template it stands in
for, so a citation of that guide's heading lands on yours. It is the only
document that names vendors (`ARCH-19`).

**Decide the scope vocabulary.** Read `contracts/jwt-claims.md` "Scope naming"
and write your first scopes into
`ADOPTION-MANIFEST.md` "The first dozen scopes".

**Fill in the placeholders.** They reach your tree only in what you render
from a template or start from a file of this repository. Record the values in
`ADOPTION-MANIFEST.md` "Placeholders" and prove the pass with that section's
command.

**Protect `main` and require the check**, before the first code commit.
Protect `main` as `WF-10` states and read the effective protection back from
the forge. Build the required check (`WF-18`) in your own CI, on any forge and
any runner: lint, the tests, `check-docs` and the secret scan, each a root
`package.json` script, behind one success-only aggregate that branch
protection requires. Its install step makes the registry setting of "Install
the packages and write what your tree holds" from the run's token, and the
live tier runs against a disposable PostgreSQL and fails closed without one.
Your app's schemas, migrations, roles and live tests are yours
(`contracts/data.md`). The deploy is yours to add (`WF-17`).

**Operator tooling stays per-machine.** Convenience tools an operator keeps in
their own harness settings never enter `package.json` or the gate.

Deliverable: a repository with no code that an agent can already work in
correctly, and a manifest that records what is adopted, what the set was
calibrated against, and who decided.

---

## Day 1: The capability runtime (it arrives with the install)

`@yourfriendaaron/capability` is the runtime, as built code: `define()` and
the `Registry`, the one invocation pipeline (`contracts/capability.md` "The
pipeline"), the REST, MCP, job and CLI surface adapters, and the error, audit,
context and JWT modules. Its source and examples are in this repository
(`templates/reference-implementations.md` is the reading order).

Day 1 is a read and a run:

1. **Run the checks on the empty tree**: the frozen install, then
   `pnpm run lint`, `pnpm test` and `pnpm run test:live` against a
   PostgreSQL server.
   Green proves the toolchain; red is an environment problem
   (`contracts/guides/platform-adapters.md` "Vendor-specific traps").
2. **Read the descriptor type** the package exports and the example in
   `contracts/capability.md`.
3. **Confirm the conformance pack is on.** Check `eslint.config.js` and
   `.dependency-cruiser.js` against `contracts/guides/enforcement.md`
   "Turning the pack on" and "Turning the boundaries on".

**Decide before the first `destructive` capability how the session layer
records claim freshness** (`AUTHZ-08`): an app that never populates the field
has `destructive` capabilities that refuse every call.

---

## Week 1: The kernel

Install and configure `@yourfriendaaron/kernel`; the runsheet's stages prove it.
Write the environment manifests first
(`contracts/guides/environments.md` "The environment manifest", "Day-one
checklist"); the kernel loads them. The first commit also wires the one local
command, and the system's first acceptance is a local boot against its tenant
(`contracts/guides/kernel-runsheet.md` "The first commit boots locally").
Then follow
`contracts/guides/kernel-runsheet.md`, in this order:

1. **Audit log.** Append-only write API and a query view.
2. **Identity.** OIDC relying party against your IdP; signing keys with
   rotation, published JWKS, the token endpoint, the consent screen.
3. **Authorization.** Apps, roles, per-user-per-app grants, and the bootstrap
   that reconciles role definitions from code.
4. **Capability registry.** Apps publish descriptors on deploy; the kernel
   serves a per-user filtered catalog.
5. **Operator console.** Audit by `correlation_id`, grants, the registry, service
   principals.

The kernel is the first real consumer of the capability runtime. If composing
it feels awkward, fix the runtime here.

**Before app #1's first feature:** the app's first acceptance, under
`WF-22`. `WF-24`'s real-client run follows once a person has signed in
(`contracts/guides/new-app-runsheet.md` "First acceptance: a local boot
against the tenant"). `dev-stack up` is the command
(`contracts/guides/environments.md` "The local real stack").

---

## Week 2+: App #1

Follow `contracts/guides/new-app-runsheet.md`. The app begins as its
declaration, `apps/<app>/app.json` (from `templates/app.template.json`;
`ARCH-26`). Pick the domain your company
understands best and where the pain is sharpest, not a toy: the first app's
conventions become the platform's. Before its first commit, the day-one list in
`contracts/architecture.md` must hold, including the legitimate deferrals it
names. Order within the app: **domain model → schema → capabilities →
surfaces → UI.**

Search comes after the app's first write capabilities and before its UI
(`contracts/guides/new-app-runsheet.md` "Making the app searchable"). Ship the
keyword leg first; bind an embedder once the golden set shows what it misses.

**Wire the capability snapshot test** (`CAP-14`, `CAP-15`) once the app
has capabilities. Three pieces of wiring come
first:

1. `apps/*` in `pnpm-workspace.yaml`, once, and the app's `package.json`
   naming the `@yourfriendaaron/*` packages it uses at the root's exact
   version.
2. An app `tsconfig.json` that emits to `./dist` and a `typecheck` script in
   the app's `package.json`; the root's `typecheck` runs every app's
   (`pnpm --filter "./apps/*" run typecheck`), so the root `tsconfig.json`
   lists no app.
3. A non-frozen `pnpm install`, so the lockfile gains the app importer.

The snapshot lives at `apps/<app>/capability-snapshot.json` and the surface
matrix beside it at `apps/<app>/surface-matrix.json`; the test at
`apps/<app>/test/capability-snapshot.test.ts`, copied from
`templates/capability-snapshot.test.ts` with its registry import pointed at
your app. One run of the generator writes both files:

```sh
node node_modules/@yourfriendaaron/contracts/templates/registry-snapshot.mjs \
  apps/<app>/dist/capabilities/index.js registry \
  apps/<app>/capability-snapshot.json apps/<app>/surface-matrix.json
pnpm exec vitest run apps/<app>/test/capability-snapshot.test.ts
```

Regenerate both files after a merge; never hand-merge them.

Wire all of `compareSnapshot`, `classifyRegistryDelta`, `auditBaseRegistryDelta`
and `checkAttestations`: the snapshot says the surface moved, the classifier
says whether the move loosened it, and the delta gate compares the merge base's
snapshot with the committed one and demands an approval marker for each
loosening. A regenerated snapshot moves with the registry, so only the base
shows what loosened. In CI, set `SNAPSHOT_BASE` to the merge proposal's base
sha and fetch the history down to it (`fetch-depth: 0`); your CI's variables
are in `contracts/guides/platform-adapters.md` "CI". With no merge base the
test fails in CI and skips with the reason elsewhere; a base that predates the
snapshot skips with its reason. A marker is appended to
`apps/<app>/capability-approvals.json`, beside
the snapshot, with the director's word in its note; the gate's report prints
the marker each unapproved delta needs, and a marker the base already carried
approves nothing. `packages/conformance/test/capability-snapshot.test.ts` in
this repository is the reference wiring.

---

## Alongside app #1: The design system

`@yourfriendaaron/design-system` ships the components, styles and fonts. The
story set, the pixel check and its committed baselines are yours, built before
app #1's interface stage by `contracts/guides/design-system-runsheet.md`.

---

## Alongside app #1: what the app adds to the gate

The required check is in force from "Protect `main` and require the check". With app #1's first commit
it gains the registry snapshot and surface matrix diff test and the app's live
tests (`contracts/guides/enforcement.md`). Custom lint rules accrete after
that, one per statically detectable rule.

---

## Quarterly: Shrink and review

- **Delete** routes with no traffic, columns with no readers, capabilities with
  no callers.
- **Access review:** who still has a grant, and do they need it.
- **Re-read the threat model** and amend it *before* the code that depends on
  the change.
- **Walk the reverse triggers** in `contracts/guides/architecture.md`. A fired
  trigger is a defect.
- **Restore a backup.**

---

## Per engagement: the director, isolation, and handover

This binds when the platform is built for somebody else
(`PHILOSOPHY.md` "The two-role operating model").

**At kickoff, write down** who holds the director role and the date it
transfers, in `ADOPTION-MANIFEST.md` "The engagement". The engagement page
(`flow-engage`) holds which tenant local connects to, who creates the
developer credentials and loopback callbacks, and what handover removes.

**Isolate the consultancy's tooling per client from day one**: separate
secrets project and machine account
(`contracts/guides/agent-environment.md` "The agent holds the use of a credential, never its value"
item 4 carries the naming), worktrees, plugin marketplaces and forge tokens.
The test: can this client be revoked at handover without touching another
client?

### Go-live readiness readback

Before go-live the agent reads, read-only:
the user's access record exists at the kernel, the tenant's consent covers
every scope the apps request, the user meets the tenant's sign-in policy,
every job's last run succeeded, and the post-deploy smoke passes
(`contracts/guides/environments.md` "Production verification"). The app
keeps a way to replay first run for one user, so an acceptance walk sees
what a new user sees.

### Handover packet

Handover transfers operability, not only access. The packet is the
engagement's Handover epic from kickoff
(`contracts/guides/plan-tracking.md` "Engagement epics"), each item a bead:

- **Owners:** of each account and each bill, by name.
- **Upkeep:** who keeps dependencies current and who deploys. If nobody
  does, Renovate runs security-only (the template's security-only variant).
- **Recovery:** the recovery point and recovery time objectives, and one
  restore rehearsed against them.
- **A runbook a non-author can follow**, with the alert recipient moved to
  the client (`OBS-11`).
- **What the user was taught**, and by whom.
- **The dependency-update policy** the client keeps.

### Offboarding checklist


1. **Rotate everything the consultancy held** (`contracts/guides/security.md`
   "Rotation schedule"); the typed config accessor is the inventory (`SEC-04`).
2. **Transfer ownership of the identity-provider application**, and move the
   owner and last-review rows in
   `contracts/guides/platform-adapters.md` "Identity provider".
3. **Remove the consultancy's service principals and grants**, confirmed from
   the kernel console.
4. **Revoke standing production access** (`DATA-17`).
5. **Removal under `SEC-20f`**, whose list this works and does not add to.
   For every machine that ran a tenant-connected local environment:
   - on the machine first: the wipe command for the local data, then delete
     the rest of the machine's part of the list;
   - at the provider, per registration: delete what the list names there. A
     consent or connection is revoked only on a registration that is local's
     alone; on one production shares it is production's and stays;
   - read each back: no registration lists a developer credential or a
     loopback callback, a registration that was local's alone holds no
     consent or connection, and nothing in the machine's part of the list
     exists. `flow-close` notes each readback on the engagement page's
     epic.
6. **Export the engagement's audit range**, with anchors where audit stage 3
   is active (`AUD-14`); below stage 3, say the export is unanchored.
7. **Hand over the plan tracker** with the repository and `refs/dolt/data`.
   The client runs `bd bootstrap` (then `git config beads.role maintainer`);
   a fresh remote needs one `bd dolt push`. `bd export` writes portable JSONL.
   Check that `bd ready` reads the workspace and that no bead holds a value
   that should be a reference (`PLAN-09`).
8. **Re-read the threat model.**

The handover date is checked at the quarterly access review
(`contracts/guides/security.md` "Access review"); a passed date is a finding.

---

## Moving up: staying current

A move is a version bump of the `@yourfriendaaron/*` pins, all to the same
version, in a pull request Renovate opens (`renovate.json`); an actionspace
release never auto-merges. The bump brings the doctrine, the templates, the
linked skills and brief, the runtime and the pack together.

**Each release ships its upgrade manifest.** What a release asks of an
adopter is `upgrade/<version>.json` in `@yourfriendaaron/contracts`, never a
list in this file. After the bump,
`pnpm exec upgrade-manifest show --from <old version>` prints every manifest
since, oldest first, each in the same sections: `steps` (each with the
repositories it applies to, one for every peer floor the release
raised: a package's peer ranges start at the version actionspace tests on,
so a pin bump there raises the floor an adopter meets, and one for every
package whose shipped Sass changed, so a stylesheet an adopter compiles
from it and commits is compiled again), `goes_red` (a
check that warns from its `warn` release and fails the gate from its
`error` release, with the `silencer`
that holds it off until then), `migrations` and the grants to paste again,
`roles_and_production` with the readbacks to run before the deploy,
`exports` an exact-export battery or story gate meets, `fixtures` with the
pattern that finds every affected test at once, `log_events`,
`rule_meanings` (a rule whose meaning changed, so the departures citing it
are re-read) and `traps`. A release published before the manifest
existed has none; its release notes stand in for it. The release body is
the manifest, rendered.

**The move, in order.** The `adopt` skill drives it:

1. A bead and a worktree off the base; the bead's assignee is the branch.
2. Every pin to the one version, then a frozen install.
3. The manifests since the old version: list each step whose `when` holds
   for this repository.
4. Your citations: run `pnpm exec check-docs --emit-index <file>` on each
   side of the bump and diff the two. An ID that vanished, and a heading
   that moved or was renamed, are the citations to re-read. A bump never
   rewrites `doctrine-local/`: re-read each local document against the
   packaged text it stands in for, and delete a departure in
   `doctrine-local/departures.md` the new text has taken up, with its
   manifest row.
5. Apply the steps, and fix every test a `fixtures` pattern finds at once.
   A check the pack gained can fail `test/conformance.test.ts` on a tree the
   last version passed: fix each finding or record it in the option it
   names.
6. Regenerate the generated files, then commit, and only then run the
   checks, so their record is of the committed tree.
7. Merge; at the deploy, run the manifest's readbacks first, and any pass
   after the deploy.

**Upkeep after handover.** A red lockfile pull request is owed work, never
closed unmerged. A critical from `pnpm audit` goes to the security-fix lane,
ahead of feature work.

A version bump needs no word; anything `WF-08` lists does.
