---
name: new-app
description: Decide whether a request really needs a new app, then create one under apps/ against the platform's runsheet. Use this whenever the director says "new app", "create a new app", "add an app", "scaffold an app", "stand up an app", "spin up an app", "we need an app for", "does this need its own app", or asks where a new business domain belongs. Use it before you create any file, because the first question here is whether the work belongs in an app that already exists, and the answer is often yes.
---

# New app

## Why this exists

Two failure modes, and the first one is the expensive one.

**Most requests for a new app are not one.** An app is a permanent boundary:
one API service, one database, one UI bundle, one hostname, one token
audience. One app serves many domains (`ARCH-02`), so the thing a new business
function usually needs is a domain inside an app that already runs. Building
app #2 for something that was a domain is the most common mistake at this step
(`contracts/guides/new-app-runsheet.md` "Should this be an app, or a domain in an app that exists?").
A wrong boundary is paid for forever.

**The first app's shape becomes the platform's shape**, whether or not anybody
decided that. Several items in the day-one list cost hours now and a
coordinated migration later. The runsheet's kernel registration steps fail in
ways that look like something else. This skill covers both.

`AGENTS.md` defines what an app is. The procedure is
`contracts/guides/new-app-runsheet.md`, and this skill does not restate it.
What follows is the filter, the orderings that must hold, and the traps.

## Step 1. Apply the filter, before you create any file

Ask in order. Stop at the first yes. From `contracts/architecture.md`, "Before
adding a new app":

1. **Do not build it.** A document, a spreadsheet, or a habit. The cheapest
   software is the software nobody wrote.
2. **Buy it.** Accounting, payroll, HR, general-purpose project tracking.
3. **A module in an existing domain.** If it shares users, model, and
   operational owner with a domain that exists, extend that domain.
4. **A new domain in an existing app.** The ordinary answer for a new business
   function (`ARCH-02`): a schema, its two roles (`DATA-05`), and a directory
   in each layer below the surfaces. No new database, no new hostname, no new deploy
   target, and none of the runsheet below.
5. **A new app.** Only if the domain's blast radius stops matching its
   neighbours', which is the extraction trigger in `contracts/architecture.md`,
   or if it holds the kernel's concerns.

**Step 4 is the answer this filter exists to reach.** The app is the deployment
unit and the domain is the unit of business meaning, so "a different business
function owns it" argues for a domain and says nothing about an app. "It feels
like a separate thing" is not the extraction trigger either.

**Be willing to answer 1 through 4.** The director asked for an app, and the
right answer is usually a domain in one that already runs. Saying so is the
work here, not a refusal of it. Name the app that absorbs it, name the domain
and the schema it adds there, and name why the blast radius still matches its
neighbours'. Then stop. Confirming that an app is the right answer belongs to
the director (`new-app-runsheet.md`, Who does what).

## Step 2. Confirm the platform is ready

Two checks, both before scaffolding, never after: open the contracts
`contracts/guides/new-app-runsheet.md` "Open the contracts" lists, and confirm
the day-one list is already true ("The day-one list is already true"). Read
that list in `contracts/architecture.md` "Day one, non-negotiable" item by
item; the registry snapshot is the one to check hardest.

## Step 3. Work the runsheet in order

`contracts/guides/new-app-runsheet.md`, "The declaration" through
"Interface", end to end. Do not reorder it. Seven orderings carry most of the
cost of getting them wrong:

- **The declaration is the first file** ("The declaration"):
  `apps/<app>/app.json`, from `templates/app.template.json`, with
  `production.deploy` `false` (`ARCH-26`). A shared file you find yourself
  editing to name the app is the defect: make that file read the
  declarations instead.
- **The decisions and `apps/<app>/README.md` next**, in the first commit
  ("Decisions, written down first"). Start from
  `templates/app-README.template.md`. The app identifier is permanent, and it
  appears in scopes, tool names, audit actions, and the token audience. It
  and each domain's name use the term `doctrine-local/glossary.md` or
  `contracts/glossary.md` gives the thing, never a rejected synonym. An app
  whose README comes last always describes a different app than the one that
  exists.
- **A local boot against the tenant before any feature** ("First acceptance:
  a local boot against the tenant"). The app's first acceptance is
  the one local command booting the real kernel and the real app against the
  tenant, up to the sign-in a person does, with the riskiest unknown proven
  first in a slice of its own; `WF-24`'s real-client run follows the first
  sign-in. That boot and its checks are not a builder's to run (`WF-23`). A
  builder proves what needs no tenant. Both manifests, `https` on loopback and the
  app's place in the one command are in the first commit (`WF-21`, `WF-22`);
  the guarded helper scripts, the environment indicator, the wipe and the
  live test that runs the command come with the scaffold ("Scaffolding"). An
  app that first runs in production gets its local stack retrofitted, through
  the boot path production depends on.
- **The database role split with the first migration** ("Database role
  split"). Retrofitting it means a coordinated credential rotation across
  every environment, for one `role-split.sql` the migration runner re-applies
  on every run.
- **Capabilities before surfaces** ("Capabilities before surfaces"). The
  surfaces are generic and already exist. Use the `capability` skill for each
  one.
- **The logger and alerts before the first deploy** ("Wire the logger and
  alerts"). Every surface, the verifier and the outbox drain require the
  logger, so the build refuses an app without one; the alerts are what nothing
  refuses, and an app that logs but pages nobody fails as silently as one that
  logs nothing.
- **The interface last** ("Interface"). It is a client of the REST surface, so
  it cannot call anything the registry does not expose.

## Step 4. Stop where the work belongs to the director

The runsheet's "Who does what" table assigns the hosting project and the
database to the director ("Infrastructure (director)"). The approval before
the first deploy is the director's too: it is the commit that sets
`production.deploy` to `true`, and you never write it on your own word. Never provision infrastructure, and
start a deploy only on the director's "deploy it". This is the permanent
boundary a new app stops at, whatever the spec's Standing decisions say.
Connection details
go in the platform's secret store, never in the repo.

The developer credentials and loopback callbacks at the tenant are created by
whoever the engagement page names, and a person types every sign-in. Prove everything up to that boundary, a builder only what needs no tenant, then say exactly
which one-time acts are left.

## The traps that fail in disguise

Every one of these presents as a different problem than it is.

| What you see | What it is |
| ------------ | ---------- |
| Sign-in fails, and it looks like a provider misconfiguration | The app's server listens on a port other than its declaration's `local.port`, or the registration lists a callback other than the `https` loopback one derived from it ("Kernel registration" step 3). |
| The conformance test fails `checkSharedFilesNameNoApp` | A shared file names the app (`ARCH-26`). Before the first commit, `rg -n -i -w '<app>' --glob '!apps/**' --glob '!docs/**' --glob '!doctrine-local/**' --glob '!.beads/**' --glob '!pnpm-lock.yaml' .` returns nothing; that is necessary, not sufficient, since the check also matches a multi-word name joined (`notesApp`, `NOTES_APP`) and reads the kernel's directory, so the conformance test is the bar. Derive what that file needs from the declarations. |
| Every CI job fails at install, and a local install works | The repository's CI was never granted a private package it now installs (`ADOPTION.md` "Grant the repository read access to each package"). |
| A test run reaches the real provider or model | Developer credentials exported machine-wide, where every test tier inherits them, and not kept in the developer credentials file (`SEC-20a`). |
| An authorization error on a capability that looks correct | A leftover identifier from the app you copied, in a scope string, an audit action, or the token audience ("Scaffolding"). Before the first commit, `rg -n -i '<source app id>' apps/<app>/` returns nothing. |
| Nothing. Every audit row the app writes is wrong, silently | A default id generator on the local `user` table column keyed to the kernel subject ("Schema and first migration", `IDN-08a`). |
| A user who holds the role sees nothing | A scope that a role grants but the app never requests never reaches the token (`contracts/jwt-claims.md`, Adding a scope). |
| A search engine indexes the app | You checked the `noindex` header in preview, not in production. Most hosts apply their own only to previews ("First deploy" step 7). |
| Adding a capability changed a file under `src/surfaces/` | The surface adapters are wrong. Fix the adapter (`CAP-13`). |
| Sign-in is broken and the logs show nothing | A sign-in callback or session refresh that catches and returns "signed out" without logging, or an entry point not under `runMain` ("Wire the logger and alerts", `OBS-05`, `OBS-06`). |

## Verify against the deploy, then close out

The local boot proved the code against the tenant; the deploy proves the
deployed configuration. Work the runsheet's closing checklist item by item. Do not mark an item done
from reading the code. Sign-in, audit emission, registry publication, and the
`noindex` header are all confirmed against the running deploy ("First deploy").
Report faithfully anything you did not confirm, and say why.

One more obligation the app inherits. Its UI copy, its error messages, and its
generated tool descriptions are product output: write them for the person who
reads them, not as an internal note. No tool in this repository checks that
for you, in seed data and fixtures included, so it is a review obligation the
app carries from its first commit.
