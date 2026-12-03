# Adoption manifest: <company>

<!--
  Copy to ADOPTION-MANIFEST.md at the root of the ADOPTING repository, never
  this one. TRACKED, never gitignored. No secret values and no customer
  records: credentials appear by NAME only.
-->

> Status: intake in progress | adopted
> Source: the `@yourfriendaaron/*` packages, at the version `package.json` pins.

---

# Part 1: Intake

The director answers all of this in one pass, before the install. An agent may
draft recommendations from what it finds in the repository, and may not decide
any of it
(`ADOPTION.md` "Preflight the target repository, then write the intake", and
`WF-09`: scaling the work down is the director's call).

**An unanswered row blocks the step that reads it.** Leave it empty rather than
guessing.

## The engagement

Fill this in even when the company building the platform is the company
running it, because "there is no consultancy here" is itself the answer and a
later reader cannot infer it from an empty table.
`PHILOSOPHY.md` "The two-role operating model" is where the three-party claim
comes from, and `ADOPTION.md` "Per engagement" is the checklist this feeds.

| Field | Value |
| ----- | ----- |
| **Company** | _the adopting organization, by name_ |
| **Director** | _which party holds the role today, and the person by name_ |
| **Handover date** | _`YYYY-MM-DD`, or `not applicable, the director is in-house`_ |
| **Isolation** | _the per-engagement secrets project, machine account and forge token, by name. The naming convention is `contracts/guides/agent-environment.md` "The agent holds the use of a credential, never its value" item 4; derive all three from the slug rather than asking_ |

## The five vendors

`ADOPTION.md` "Write your platform adapter". These are what
`doctrine-local/platform-adapters.md` is written from, the only document
permitted to name a vendor (`ARCH-19`).

| Requirement | Vendor | Notes |
| ----------- | ------ | ----- |
| **Git forge** | _e.g. GitHub, GitLab, self-hosted_ | _whether required status checks and branch protection with no admin bypass are enforceable on `main` on this plan_ |
| **Hosting platform** | | |
| **Database host** | | |
| **Identity provider** | _the client's own Entra or Google tenant_ | _whose console, and who owns it_ |
| **CI** | | |

The identity row names the tenant the kernel federates to (`IDN-10`); nothing
is chosen, bought or self-hosted.

## The threat model

The five questions are in `ADOPTION.md` "Write your threat model", with the
reasoning for each. Answer them here; the answers are what
`doctrine-local/threat-model.md` is written from.

| Question | Answer |
| -------- | ------ |
| **Users** | _who they are, and how many. Whether all of them are trusted_ |
| **Adversarial or anonymous** | _any external or adversarial user. Any anonymous surface at all_ |
| **Most sensitive data class** | _the highest rung the platform will hold, in the vocabulary of `CAP-16`_ |
| **Within-app access** | _whether any app needs differential access inside itself, or every signed-in user legitimately sees everything that app holds_ |
| **Blast radius** | _what one compromised employee account reaches_ |

Threats 4 and 5 (prompt injection through ingested content, and the authoring
agent's own environment) have no row:
`contracts/guides/security.md` "Threat model: write yours first".

## The contract set

All of Tier 1, read on demand (`contracts/README.md` "How a contract reaches
you").

## Placeholders

`ADOPTION.md` "Fill in the placeholders". The installed packages keep their
`acme` examples and the `@yourfriendaaron/*` name; the namespace of the
packages you author is yours. A placeholder reaches your tree only in a file
you rendered from a template or started from one of the core repository's.
`<app>` is a generic for every app in contract prose; it becomes concrete only
in its declaration (`apps/<app>/app.json`, whose `local.port` is its local
port), registered redirect URIs and what you author under `apps/`.

| Placeholder | Replacement |
| ----------- | ----------- |
| `acme` | _the company slug_ |
| `os.acme.com` | _the kernel hostname_ |

**Verify the pass.** The command must print nothing:

```sh
git grep -nI acme -- ':!ADOPTION-MANIFEST.md'
```

## The first dozen scopes

`ADOPTION.md` "Decide the scope vocabulary". Scopes name capabilities, never
privilege tiers: `crm:firm.create`, not `crm:admin`. Format and the naming
rules are `JWT-11` to `JWT-15`.

| Scope | What it authorizes |
| ----- | ------------------ |
| `<app>:<resource>.<verb>` | |

## Local ports and app #1

| Field | Value |
| ----- | ----- |
| **Port block** | _the local development range each app's `local.port` in `apps/<app>/app.json` is taken from_ |
| **App #1 domain** | _the domain the company understands best and where the pain is sharpest_ |
| **Why this domain** | _one sentence_ |

---

# Part 2: Record

The agent maintains this half. Every runsheet reads it before it starts and
writes to it when it finishes.

## What is adopted

Every `@yourfriendaaron/*` dependency is pinned exactly, all at one version.
The version is the pin in the manifests named here and is not repeated,
because a version bump moves it (`ADOPTION.md` "Moving up: staying current").

| Package | Adopted | Pinned in |
| ------- | ------- | --------- |
| `@yourfriendaaron/contracts` | ` ` | _root `package.json`_ |
| `@yourfriendaaron/capability` | ` ` | |
| `@yourfriendaaron/runtime-pg` | ` ` | |
| `@yourfriendaaron/conformance` | ` ` | |
| `@yourfriendaaron/design-system` | ` ` | |
| `@yourfriendaaron/dev-stack` | ` ` | |

**Bump command:** _left blank when the pins install from the registry; the
command that moves every package to a version when this repository vendors
them as tarballs (`adopt` step 2 runs it)._

## Steps completed

`ADOPTION.md` day 0, in its order. An unticked step is not a to-do list item; it
is a statement that the steps below it are not safe to start.

| Step | Done | Notes |
| ---- | ---- | ----- |
| Preflight and intake | ` ` | |
| Repository granted Read in each installed package's "Manage Actions access" | ` ` | |
| Packages installed, frozen, at one exact version | ` ` | |
| Harness load check: the context report lists the bootstrap file and `AGENTS.md` | ` ` | |
| `check-docs` is the last step of `lint` | ` ` | |
| Threat model written in `doctrine-local/threat-model.md` | ` ` | |
| Platform adapter written in `doctrine-local/platform-adapters.md` | ` ` | |
| Scope vocabulary written down | ` ` | |
| Placeholder pass clean | ` ` | |
| Trunk loop and branch protection | ` ` | |
| Day 1 Capability runtime read and run | ` ` | |
| Week 1 Environment manifests written | ` ` | |
| Week 1 Kernel | ` ` | |
| Local real stack up; one real external client run end to end | ` ` | |
| Week 2+ App #1 | ` ` | |
| With app #1 Registry snapshot and its diff test | ` ` | |
| Design system, before app #1's interface stage | ` ` | |
| App #1's snapshot and live tests in the gate | ` ` | |

## Departures

Every departure this repository carries, with what made it necessary and what
would end it. A departure with no revisit trigger is a permanent exception
that nobody decided to make
(`contracts/guides/architecture.md` "What we explicitly defer"). The row holds
the rule, why and trigger; the operative text is under its heading in
`doctrine-local/departures.md`, which the row names.

| Departure | Rule it departs from | Why | Revisit trigger |
| --------- | -------------------- | --- | --------------- |
| | | | |

Two that are common enough to name. A client with a compliance requirement to
run identity in-house is a departure from the platform's identity model
and not a redesign. A forge that will not enforce required status checks is a
departure, and it leaves the hosted gate and branch protection as the
controls.

## Production access

No register is kept here. `DATA-17d` deliberately creates none: Git is the
history of what changed and when, and the deployment and job records are the
history of what ran, where and when. Standing access is the credential
inventory (the typed accessor, `SEC-04`), the kernel's grants and each
app's managed SQL path (`DATA-17e`), and the
director's instruction scoped to the action is what authorizes a write.

## Local documents

Each document this repository owns that stands in for packaged text
(`ADOPTION.md` "Install the packages and write what your tree holds"). Where
the two disagree, the local one governs; every other contract binds as the
installed version writes it.

| Local document | Stands in for |
| -------------- | ------------- |
| `doctrine-local/threat-model.md` | `contracts/guides/security.md` "Threat model: write yours first" |
| `doctrine-local/platform-adapters.md` | `contracts/guides/platform-adapters.md` |
| `doctrine-local/departures.md` | _each rule a "Departures" row names_ |
| `doctrine-local/deviations.md` | `packages/design-system/GUIDE.md` "Deviations", for the components and tokens this repository builds where Carbon ships none (`DSN-01`, `DSN-14`) |

## Vendor permission inventory

One row per permission (`CONN-11`).

| Registration | Permission | Narrowed by | Negative test | Used by |
| ------------ | ---------- | ----------- | ------------- | ------- |
| _never the kernel's sign-in registration_ | | | | |
