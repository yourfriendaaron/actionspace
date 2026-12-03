# Contracts

Tier 1 (`contracts/*.md`) holds the rules; "Binding and advice" says which
bind. Tier 2 (`guides/`) holds rationale and procedure. Each file's
`Governs:` header says what it is read for.

## How a contract reaches you

`AGENTS.md` is the one file every harness loads. Its pointer index is
generated from each file's `Governs:` header by `pnpm run routing`
(check-docs) and is never committed. Every contract is read on demand.
**A checked or binding rule holds whether or not its contract has been read.**

## Conflict resolution

- **Security wins, always.** When `security.md` or its guide conflicts with
  another contract, the other contract is amended. This is the only fixed
  precedence.
- **Capability wins over surface.** A surface contract (`api.md`, `mcp.md`,
  `design.md`) never puts logic or authorization in a surface.
- **Anything else: pick the option that delivers the journey, record it and
  continue.** An inter-contract disagreement is then fixed by an amendment
  (`WF-05`), never silently in code.

## Departures

A decision that differs from a core rule is a departure. The adopter records
it in `doctrine-local/departures.md`, the one home the checker reads, citing
the rule's id; it is never an ADR. An ADR is for a decision that is all three:
hard to reverse, surprising without context, and a real trade-off.

- **An accepted risk against a binding rule lives only in
  `departures.md`.** A checker exemption (a path or option a check skips)
  lives in `doctrine-local/exemptions.md`, never as a departure.
- **Each departure carries an upstream line:**
  `Upstream: candidate | local`. `candidate` is a defect or gap in the core
  that other adopters would hit; `local` is this adopter's alone.
  `flow-close` lists each new candidate, and the quarterly review files
  them against the core.
- **Generic work is built in the core first:** a test
  harness, package behaviour or a doctrine gap. An adopter-local copy is a
  departure naming the upstream bead.
- **A rule two adopters depart from is reviewed for amendment.**

## Rule identifiers

Every Tier 1 rule carries a permanent identifier before its title:

```
13. `SEC-13` · **Programmatic callers authenticate with kernel-issued
    JWTs**, …
```

- **A citation is a rule id or a quoted heading, never a section number or a
  list position** (`SEC-13`; `guides/security.md` "Rotation schedule"). List
  numbers are display only.
- **A rule retires by amendment.** One that is wrong, unenforced and unmissed,
  or replaced by a stock check is deleted, with its citations, in the same
  change. A new rule takes a number never used before.
- **Format:** prefix of two to six capitals, a hyphen, exactly two digits,
  optional sub-letter (`DATA-17c`); numbering per contract starts at `01`. A
  token of this shape with a prefix no contract defines is not checked, so
  non-rule labels avoid the shape. Backticks in markdown; bare in shell
  scripts, where a backtick is command substitution.

## Binding and advice

Every rule is in one of three classes:

- **Checked.** A lint rule, test or gate names the rule and refuses a
  violation. The generated enforcement table lists them
  (`guides/enforcement.md` "Lint rule catalog").
- **Binding.** It is in the binding list below, under the one heading that
  says why no check holds it whole. A violation is a review finding.
- **Advice.** Its definition carries `[advice]` after the id. It guides the
  builder, is not a review finding and is never a question for the director.

A sub-rule takes its rule's class unless it is tagged or listed itself. A
rule whose class is in doubt is binding. A piece of advice broken twice in
ways that matter has its cause removed; it becomes a new check only on the
director's word (`WF-08`).

**The binding list.** The heading an id sits under is its reason. An id
under the fifth leaves the list when an existing check comes to hold it
whole; building a check for it needs the director's word (`WF-08`).

**Judgement.**
`ARCH-07`
`ARCH-21`
`ARCH-21b`
`ARCH-22`
`ARCH-22a`
`ARCH-22b`
`ARCH-26`
`AUD-01`
`AUD-12`
`AUD-17`
`AUTHZ-01a`
`CAP-13a`
`CAP-20`
`CNT-01`
`CNT-03`
`CONN-04`
`CONN-05`
`CONN-17`
`CONN-18`
`CONN-24`
`DATA-01`
`DATA-05`
`DATA-05b`
`DATA-21`
`DSN-15`
`ERR-03a`
`ERR-07`
`ERR-09`
`ERR-12`
`IDN-01`
`IDN-08`
`IDN-09`
`JWT-11`
`JWT-13`
`JWT-14`
`JWT-15`
`MCP-11`
`MCP-26`
`MCP-28`
`MCP-30`
`NTF-01`
`OBS-05b`
`OBS-09`
`PLAN-01`
`PLAN-09`
`SCOPE-01`
`SCOPE-03`
`SCOPE-04`
`SCOPE-05`
`SCOPE-06`
`SCOPE-07`
`SEC-01`
`SEC-08`
`SEC-17`
`SEC-19`
`SEC-21`
`SEC-24`
`SEC-26`
`WF-01`
`WF-03`
`WF-05`
`WF-09`
`WF-17`
`WF-21`
`WF-23`
`WF-28`

**Outside the repository.**
`AUD-14`
`CONN-08`
`CONN-11`
`CONN-19`
`DATA-22`
`DSN-18a`
`OBS-11`
`SEC-18`
`SEC-20`
`SEC-25`
`SEC-28`
`SEC-31`
`WF-10`
`WF-18`
`WF-29b`
`WF-39`

**Adopter-built kernel behaviour.**
`AUD-02`
`AUD-13`
`AUD-15a`
`AUTHZ-14`
`IDN-04`
`IDN-11`
`IDN-12`
`IDN-13`
`IDN-14`
`IDN-15`
`JWT-03`
`JWT-04`
`JWT-05`
`JWT-06a`
`JWT-16`
`JWT-17`
`JWT-18`
`MCP-21`
`SEC-30`

**The director's word.**
`DATA-17`
`SCOPE-02`
`WF-08`

**No check yet.**
`API-13a`
`API-18a`
`ARCH-21d`
`ARCH-22l`
`ARCH-25`
`AUD-06d`
`AUD-07`
`AUD-10`
`AUTHZ-06`
`AUTHZ-08`
`AUTHZ-11`
`CAP-11a`
`CAP-13b`
`CAP-18`
`CAP-22`
`CAP-26`
`CAP-29`
`CAP-31`
`CAP-32`
`CAP-34`
`CAP-35`
`CNT-02`
`CNT-04`
`CNT-05`
`CNT-06`
`CNT-07`
`CNT-08`
`CNT-09`
`CNT-10`
`CONN-03`
`CONN-13`
`CONN-20`
`CONN-22`
`CONN-23`
`DATA-12`
`DATA-14`
`DATA-15`
`DATA-16`
`DATA-20`
`DATA-23`
`DATA-24`
`DATA-25`
`DATA-26`
`DATA-27`
`DATA-28`
`DSN-18`
`DSN-19`
`DSN-20`
`DSN-24`
`DSN-25`
`DSN-26`
`DSN-27`
`DSN-28`
`DSN-29`
`DSN-30`
`IDN-10`
`JWT-07`
`MCP-06a`
`MCP-16`
`MCP-31`
`MCP-32`
`MCP-33`
`MCP-34`
`MCP-35`
`MCP-36`
`MCP-37`
`NTF-02`
`NTF-03`
`NTF-04`
`NTF-05`
`NTF-06`
`NTF-07`
`NTF-08`
`NTF-09`
`NTF-10`
`NTF-11`
`OBS-05j`
`OBS-09b`
`SEC-10a`
`SEC-29`
`SEC-34`
`WF-27`
`WF-29`

## Rule status tags

A guide rule's tag says whether it binds and what enforces it:

- `[implemented]`: active, enforced by code or CI this repository ships, or by
  a named act in a console no agent here can reach. A rule enforced only by
  someone reading it is not `[implemented]`.
- `[adopter-built]`: active and binding from an adopting system's first app,
  but the control is one the adopter builds or configures (its sessions, its
  infrastructure, its own schemas and procedures). Nothing this repository
  ships enforces it. The app's addendum
  (`guides/security.md` "Per-app addenda") records it `[implemented]` once
  built.
- `[deferred]`: the target if the threat or load model changes or a named
  mechanism lands; states its activation condition. Code not meeting it is not
  in violation; do not build toward it speculatively or remove working code for
  it.
- `[aspirational]`: gated on an architectural precondition not yet in place.

`guides/security.md` uses them, on a section heading or on one bullet within
it; an untagged rule in another guide is active.

## Headers and versioning

Every contract and guide opens with a blockquote header that check-docs reads.

- **`Governs:`** (required) names the kinds of work the file must be read for.
- **`Paths:`** (optional) lists the globs whose files select it.
- **`Status:`** `stable` | `draft` | `deprecated` | `template` says how
  settled a file is, not that an adopter has proven it. `stable`: in force, and
  changed only by deliberate amendment. `draft`: in force, still being shaped.
  `template`: content an adopter's own document stands in for
  (`ADOPTION.md` "Write your threat model", "Write your platform adapter"); it
  never becomes `stable` as written.
- **Packages are published with CI-assigned versions; adopters pin exact
  versions and upgrade via Renovate.** Otherwise commits identify: a change is
  named by its SHA (a 12-character prefix for humans), the audit build stamp
  opens with one (`AUD-06c`), and a merge is its pull request and merge SHA
  (`WF-10`). Compatibility lives at the
  boundaries that have one — the `/v1/` path (`API-03`), the migration
  sequence, the resource version (`DATA-08`) — and a capability changes
  compatibly by addition or a deprecated-and-replaced successor (`CAP-24`,
  `API-15`).

## Adding a contract

Add one only when, without it, two pieces of code, apps or surfaces would
silently disagree about shape, identity or behavior, and the answer fits on
one page of edit-time rules; otherwise it is a guide or a code comment. A new
contract starts `Status: draft` and becomes `stable` on the director's word.
