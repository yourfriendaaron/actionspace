# Scope contract

> Tier 1 contract · Status: draft
> Governs: what belongs in the core: placing any new work request, adding a
> kernel area or a package, or an optional area's opt-in

**actionspace is** the core every client system builds on: the doctrine in
`contracts/` and the packages an adopter installs. The kernel holds identity,
authorization, audit, the capability registry, the kill switch and spend; the
packages beside it hold the capability pipeline, its PostgreSQL runtime, the
conformance checks, the doctrine itself, the design system and the local
stack. The doctrine states the outcomes and controls every system holds.

**actionspace is not** an app, a product or any adopter's domain. No client
app is built here, and nothing here names a vendor, a tenant, a client's
term or a client's process. Its inventory is drawn: past it, the core takes
fixes, not growth.

## Hard rules

1. `SCOPE-01` · **Every new work request is placed before a bead opens,
   whoever asks.** A new work request is one that would open a bead that is
   not a child of placed work: an adopter's ask, the director's, an agent's
   own proposal, or an addition to a release in flight. An audit or verify
   finding, a follow-up inside placed work and an efficiency fix are not.
   - **1a.** **A defect is fixed in the core; anything else is a change.** A
     defect is the core contradicting its own contract, `GUIDE.md` or
     documented behaviour, and it skips the other tests. A change that adds
     behaviour is a change however it is filed, and takes 1b to 1e.
   - **1b.** **Other adopters would hit the same gap**: a `candidate`
     (`contracts/README.md` "Departures"). The verdict names where the gap
     comes from: core parts used as documented pass; the asker's own
     composition, content or styling fails. It also says what the asker
     loses by keeping its stand-in.
   - **1c.** **It is neutral**: it names no vendor, tenant, domain or client
     term, and reaches a vendor only through a port with an adapter per
     vendor.
   - **1d.** **It is universal or opt-in**: every adopter needs it, or it is
     opt-in per adopter or app with today's behaviour as the default.
   - **1e.** **It takes the cheapest form that delivers**, in this order: a
     pointer to what already covers it; a guide entry (`[advice]`); a
     mechanism in a package with the choice left to each adopter; the
     instance itself, only when every adopter would write it the same way;
     a binding rule, only for an outcome or control `SCOPE-06` names. A new
     export, prop, area or rule is taken only when extending an existing one
     cannot deliver, because each one costs every adopter at every upgrade.
     An ask for an agent-interaction card, field, action, state or
     presentation is answered with a pointer to the framework (`MCP-37`);
     only a missing extension point is the core's.

   A change that fails 1b, 1c or 1d stays the asker's. An adopter gets the
   verdict and the route to keep it local, as a `local` departure; the bead
   closes with the verdict, and a second adopter asking the same reopens it.
   The director's request that fails is not built: the verdict goes to the
   director with the recommended form and what they lose, and waits for
   their word as a scope cut does (`WF-08`); an override is built, and the
   bead records it as the director's. The bead's first
   note records the verdict on each test, the asker's terminal and the ask's
   acceptance, whatever the request (a defect, an upgrade gap, a feature, a
   local stand-in to replace): a complete numbered list of behaviours, each
   testable and written in words, and the stand-in commit it describes:
   every ask carries that list. A resent ask replaces it. The session that
   opens the bead replies to the asker with its id. An ask whose code can
   be shared may also name the stand-in's files and tests; the building
   session then reads them before the build, and the bead's acceptance
   covers every behaviour they pin. An
   ask that says its code is private carries only the list, and the package
   side reads nothing of the adopter's. Either way no adopter text enters
   the package: the build writes the package's own tests for every listed
   or pinned behaviour, in its own words and values, and a behaviour the
   package deliberately does differently is named back to the asker, with
   its reason, before the first candidate (`WF-29b`).

2. `SCOPE-02` · **The inventory below is the whole core, and adding to it
   waits for the director's word.** A kernel area is a directory under
   `packages/kernel/src/capabilities/`; a package is a directory under
   `packages/`. `packages/conformance/test/core-inventory.test.ts` fails on
   one the inventory does not list and on a listed one that is gone. A
   request that passes `SCOPE-01` still waits for the word when it adds an
   area or a package.

3. `SCOPE-03` · **An optional area is opt-in at composition.** A composition
   turns it on by declaring its capabilities, and serves none of its pages
   when it does not. A composition that declares it keeps today's behaviour.
   `declareKernelCapabilities` declares every area, so the default
   composition takes them all; a composition leaves an optional area out by
   declaring areas itself. How each is turned on:
   `guides/kernel-runsheet.md` "Optional areas".

4. `SCOPE-04` · **An optional area stays in the core.** An adopter that
   does not use one leaves it out of its composition (`SCOPE-03`); no area
   is removed because an adopter does not call it.

5. `SCOPE-05` · **Finishing a stage the kernel runsheet documents is
   finishing, not growth.** The stage's area joins the core tier in the
   change that builds it, without a further word: Stage 7, the address
   lookup, is one.

6. `SCOPE-06` · **The doctrine states outcomes and controls, not adopter
   internals.** A rule says what every system must achieve or hold (its
   security, its data, its audit, its release) and leaves how an adopter
   builds its own app to the adopter. A rule two adopters depart from is
   reviewed for amendment (`contracts/README.md` "Departures").

7. `SCOPE-07` · **The core ships no machinery for what an adopter's own
   tooling owns.** No check, script or file reader in the core reads,
   parses or dictates an adopter's CI, test runner, package scripts or
   build configuration, and no rule names one. Such a rule states the
   outcome and binds by its text (`contracts/README.md` "Binding and
   advice"). The one exception is a check that holds a control the threat
   model names (`guides/security.md`), citing it. A rule's approval is not
   approval of a check: a new check, script or reader is named to the
   director on its own (`WF-08`), with the control it holds.

## The inventory

The tier decides what an adopter meets. **Core** is in every system.
**Optional** is opt-in (`SCOPE-03`): a kernel area by declaring it, a
package by installing it. **Internal** is the core's own test harness, not
for adopters.

| Tier | Kernel areas | Packages |
| --- | --- | --- |
| core | `audit`, `authorization`, `clients`, `freeze`, `grants`, `principals`, `sessions`, `signing-keys`, `spend`, `spend-policy` | `capability`, `kernel`, `runtime-pg`, `conformance`, `contracts`, `design-system`, `dev-stack` |
| optional | `displays`, `agents`, `agent-ledger`, `mandates`, `inbox`, `model-credentials` | `agent-runtime` |
| internal | none | `kernel-fixture` |
