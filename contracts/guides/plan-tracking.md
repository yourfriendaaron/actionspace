# Plan tracking guide

> Tier 2 guide · companion to `contracts/workflow.md` · Status: draft
> Governs: setting up or following build sequencing: the beads workspace, the
> `focus` outcome, priorities, a bare "go", the session note, the parking
> list
> Paths: `.beads/**`

The rules are `PLAN-01` to `PLAN-14` in `contracts/workflow.md` "The plan
loop"; this guide carries the reasoning and the mechanics, and the nine `flow-`
skills are the short procedures.

## The two layers

The layers are defined in `contracts/workflow.md` "The plan loop". Mixing
lifetimes is the failure they prevent: an append-only plan document
accumulates conflicting copies until no session can tell which is current,
and a local file goes stale as a second record.

Everything a session produces has a home in the workspace, which is on
`origin` after every sync:

| What a session produces | Where it goes | Written with |
| --- | --- | --- |
| An outcome's spec | the epic's `design` (or the committed document `spec-id` names) | `bd create --type epic --design-file -`, `bd update <epic> --design-file -` |
| A slice's steps and exclusions | the slice's `design` | `bd create … --design` |
| What happened, what was tried, what failed | the bead's `notes` | `bd note <id> "…"` |
| Where a session stopped | the last `notes` entry on each claimed bead | `bd note <id> "session: …"` |
| A choice a revert undoes | a decided comment on the epic, one line | `bd comment <epic> "Decided: X, because Y"` |
| An ask-list item or a scope cut the director has not answered | a deferred bead labelled `human` | `bd create --type decision -l human`, `bd defer` (§"The director's moves") |
| The director's answer, a review finding | a comment on the bead | `bd comment <id> "director: …"`, `bd human respond` |
| A proposed change to an approved spec | a comment on the epic until approved | `bd comment <epic> --stdin` |
| A criterion the director adds to a pass | an `unverified` bead labelled `pass`: every full checklist lists it until the pass that proves it closes it (`PLAN-07`) | `bd create "<criterion>" -l pass -s unverified --acceptance "<done-means>"` (§"The director's moves") |
| A pass's checklist | no bead: it is printed from the scope the director named, and printed again on demand | the `flow-verify` stage |
| A failed item of a pass | a note on the item's bead while that bead is open; otherwise a bug bead under the same epic | `bd note <id> "pass fail: <item>, <id or path>"` |
| A passed item of a pass | the close reason of the `unverified` bead the pass proves, with its sha (`PLAN-07`); for every other bead, and for a closed one always, nothing: the result is reported | `bd close <id> -r "pass <sha>: <item>, <id or path>"` |
| A fact about the workspace no bead owns: a constraint, a dead end, a trap | the committed document that governs its area, in the same branch as the work that found it (`PLAN-14`) | an edit to that document; never `bd remember` |

Long text enters a field through stdin (a quoted heredoc), so no file is left
behind: `bd update <id> --design-file - <<'EOF'` … `EOF`.

**Why work lives outside the tree.** A work layer on one vendor's tracker
cannot travel with the doctrine, and outside the tree no tracker edit dirties
a checkout, rides a pull request or runs the gate. Sync rides the git remote
under `refs/dolt/data`, beads' own transport, so the plan needs no forge API,
token or rate limit.

## The fields

The fields, types and order are `PLAN-03`. Notes on each:

- **An epic's `design`.** `bd show <epic>` prints it; `bd history <epic>` lists its
  versions and `bd show <epic> --as-of <commit>` prints one, which is how an
  approved spec's changes are traced. `spec-id` is set only when a committed
  document is the spec's home; the `design` then carries the checkpoint and a
  pointer, never a second copy.
- **`notes` and comments.** `bd note` appends to the notes, and
  `bd defer --reason` appends there too; comments are timestamped and
  attributed. `bd show <id>` prints both.
- **No memories** (`bd remember`). A memory sits outside the tree, so the
  change that makes it false never edits it, while `bd prime` loads every one
  into every session. A workspace keeps none (`PLAN-14`).
- **Relationships.** `--deps blocked-by:<id>` is a hard prerequisite (slice B
  needs slice A's schema), never preference order. `--parent <epic>` is epic
  membership. Never set both to the same target: bd rejects the collision.
  `--external-ref` joins a bead to a legacy identifier, so `bd search` finds
  it by that id.
- **`live` and `pass`** are set at slicing, from where the acceptance can be
  settled: the deployed configuration is `live`, a journey on the local real
  stack against the real tenant is `pass`. How each closes: `PLAN-07`.
- **`bd lint`** reports an open bead missing its done-means (a task's
  acceptance, an epic's acceptance); run it after slicing.

## The priority rubric

Agents set priority by this rubric and nothing else (`PLAN-05`):

| Priority | Means |
| --- | --- |
| **P0** | The director said now, or production is broken. |
| **P1** | Blocks other ready work, a client-facing defect, or the spec the director most recently handed over. |
| **P2** | The default for work under an approved spec. |
| **P3** | Planned work under a spec that nothing waits on. |
| **P4** | Planned work the director asked to keep and has not scheduled. |

A refactor, a hardening idea or a gap with no spec behind it is a
parking-list line, not a bead.

## The director's moves

The director steers in conversation, one sentence each; the agent runs the
command:

| The director says | The agent runs |
| --- | --- |
| "now: X" | `bd create "X" -p 0` or `bd update <id> -p 0` |
| "defer X [until when]" | `bd defer <id> --reason "director: …" [--until …]` |
| "drop X" | `bd close <id> -r "director: dropped"` |
| "shape this" / "slice this" | the `flow-shape` / `flow-slice` skill |
| "what's waiting on me?" | `bd human list` |
| "remember X" | X written into the committed document that governs its area |
| "focus on X" | `bd label add <epic> focus`, and `bd label remove <old-epic> focus` (§"The selected outcome (focus)") |
| "option N" / an answer | `bd human respond <id> "director: …"` for a `decision` bead (comments and closes it); for a work bead `bd comment <id> "director: …"`, `bd label remove <id> human`, `bd undefer <id>` |
| "in the pass, also check X" | `bd create "X" -l pass -s unverified --acceptance "<done-means>"`, with `--parent <epic> --no-inherit-labels` when it belongs to an outcome |
| "hand off" / "write a session log" | `flow-close` "Session notes" |

**Recording a question for the director** (`WF-05` says which choices are
one), the consequence in plain words first:

```sh
bd create "Decide: <question>" --type decision -l human --silent \
  --parent <epic> --no-inherit-labels --notes "1. <recommended> — <consequence>
2. <alternative> — <consequence>
Release: the director's choice in conversation."
bd defer <decision-bead> [--until <when>]   # off the frontier, on the queue
bd dep add <waiting-bead> <decision-bead>   # work that waits on the answer
```

A choice off the ask list is no bead: the agent takes the spec's default
and logs it as decided.

## The session protocol

In Claude Code the tracked `SessionStart` hook runs `bd prime`, so the brief
is in context before the first prompt and
again after a compaction; a session then reads each bead it holds
(`bd list --assignee <branch>`) for its latest note.

The stages are the nine `flow-` skills the brief lists; a bare "go" is
`flow-build`. What they leave out:

- **`flow-build`.** The focus read passes `--all` so a labelled closed root
  shows up. Say which bead you took and the outcome it owes.
- **`flow-ship`.** The merge note is written to each bead as its recorded
  assignee (`bd --actor <assignee>`).

**A session note carries the why, not the diff.** Git owns what changed. The
note carries what was asked in the director's framing, what was weighed and
what ruled each option out, what was verified and what was not, and what is
deliberately half-done. A next step is real outstanding work or nothing; a
guess is phrased as the open question it is.

If nothing under the selected outcome is ready, `bd ready --parent <focus>
--explain` names what blocks each descendant: report the smallest useful
thing, such as the top deferred bead and its release line, and stop; never
invent work.

## Discoveries and the parking list

Finishing a bead opens no new ones. Each discovery is sorted where it is
found.

| The discovery | What happens |
| --- | --- |
| Inside the bead's acceptance, needed for its change to work, or a defect in what this work wrote or changed, however wide its fix | Fixed in the same branch. |
| A breach, anywhere in the tree, of a rule this work writes or enforces, a check scope that misses code the rule covers included, or a tool failure this work hit or worked around | Fixed in the same branch: the code's age is no reason to park it. |
| In code this work did not touch, under no rule it writes or enforces, below the ship floor | One line on the epic's parking list. No bead. |
| Above the ship floor: a security or data defect, a broken journey | A bead under the epic, and the handoff says so first. |

- **The parking list** is the epic's notes that open `parking:`, one line
  per item, read between outcomes, when most of it is deleted. Its lines
  never block the epic, which closes when its final acceptance holds.
- **Every handoff states `opened: n`.** Slicing planned work in `flow-slice`
  is the one place beads are created in number.

## Misses and rule ideas

`flow-close`'s retro writes lines, never beads or rules.

- **One rule-ideas bead per workspace**, under no epic, holds each miss as
  a line with a count (`bd note <id> "seen <n>: <what happened>"`), and each
  idea for a rule. It is read between outcomes.
- **A miss is fixed at its cause on its second occurrence:** delete or
  change what produced it (the template, the API that invites it, the copied
  fact), or fold it into a check that already runs. Anything new to run
  waits for `WF-08`. A miss nothing removes is dropped at two.
- **The template or reference implementation an agent copied a mistake from
  is fixed before a rule is written.**
- **An escape closes its class.** A defect found after a release published
  is labelled `escape` on its bead. Its fix removes the cause of the class and
  carries the unit case that fails without it, in an existing suite; a red
  case in the canary (`WF-29`) is added only when the cause cannot be
  removed.

## Decision records

A ruling a commit cites is a one-line decided comment on the epic. A
decision record is written only when three answers are yes: hard to reverse,
surprising without context, a real trade-off. Any "no" means a decided
comment, a spec line or a code comment. A record that fails the test is
deleted, and records about one decision are merged.

## Setup

**Machine setup**, once per machine: `bd` on PATH (machine provisioning like
`git`, not a repository dependency, so `package.json` and the lockfile carry
nothing for it). On a new clone, `bd bootstrap` reads the workspace from
`refs/dolt/data`, then `git config beads.role maintainer`. A fresh remote is
seeded once with `bd dolt push` before the first `bd sync`. Disable anonymous
metrics: `bd config set metrics.disabled true`.

**Repository setup**, once: `.beads/PRIME.md` is tracked, a symlink to the
shipped `templates/beads/PRIME.md` (in an adopting repository, through the
installed `@yourfriendaaron/contracts` package), so every clone and worktree
primes with the same brief and an upgrade updates it. The workspace defines
its one custom status, then syncs:

```sh
bd config set status.custom "unverified:frozen"
bd sync
```

`status.custom` is kept in the bead store, so the sync carries it to every
clone and `bd bootstrap` brings it to a new one; no machine sets it again.
The command replaces the whole list: a workspace with other custom statuses
names them in the same comma-separated value. The same commit adds the
tracked `.claude/settings.json` wiring, never an earlier one, because the hook
without the brief injects bd's default text:

```json
{
  "$schema": "https://json.schemastore.org/claude-code-settings.json",
  "autoMemoryEnabled": false,
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "bd prime"
          }
        ]
      }
    ]
  }
}
```

Any project memory the harness already holds
(Claude Code's `~/.claude/projects/<path>/memory/`, one per checkout path,
worktrees included), and any bead memory (`bd memories`), is checked
against the code: each fact still true moves into the committed document
that governs its area, then the directories are deleted and every key is
`bd forget`.

## Costs and traps

- **Every `go` begins with `bd sync`.** It exits 2 and pushes nothing when
  two machines edited one bead without syncing first; resolve by hand.
- **The claim lease TTL is fixed at 300s.** The `claim.ttl` config key is
  silently ignored; reconcile a stranded claim by branch existence (`flow-close`), never
  by lease age: in a long session every lease reads stale to a blanket
  `bd reclaim`.
- **An assigned bead closes only as its claim.** `bd close` refuses a bead
  assigned to another actor; close it as its recorded assignee,
  `bd --actor <assignee> close <id>`.
- **bd refuses a status the workspace has not configured:** `invalid status`
  until `status.custom` names it (§"Setup").
- **A bare `bd list` leaves out `unverified` beads,** as it does closed ones:
  name the status (`bd list --status unverified`) or pass `--all`.
- **`bd init` (bd 1.3) writes `.beads/` into the primary checkout wherever it
  runs.** Run in the primary, it commits there with git hooks skipped,
  `.beads/config.yaml` included; run in a worktree, it commits nothing. bd reads
  `metadata.json` from the primary: without it, bd opens an empty database
  named `beads`. The stock `README.md` contradicts this loop: overwrite it with the pointer this
  repository's `.beads/README.md` carries.
- **`bd prime` without `.beads/PRIME.md` prints bd's default brief,** headed
  "Beads Workflow Context", which contradicts this loop: the link is missing
  or dangling, as when the package is not installed in that checkout. Install.
- **`bd doctor` is unsupported in embedded mode:** it prints "not yet supported
  in embedded mode" and exits 0, so it reports nothing and belongs in no gate.
- **Why `PLAN-09` bars secrets and PII.** The Dolt history is on `origin` after
  every sync, so a leak is in every clone and deleting the record is not a
  recall.

## Reverse triggers

- **Embedded-mode lock contention that makes writes fail**, not merely queue,
  means server mode (`bd init --server`), decided then.
- **Beads abandoned upstream or its format broken:** `bd export` writes JSONL
  and the loop falls back to a flat file until a successor is chosen.

## What is not adopted

**Not adopted**, so nobody rebuilds them piecemeal: molecules, wisps, swarms,
gates, formulas, federation, `bd setup` and `bd onboard` (they write bd's
default instructions and hooks), bd's own git hooks, auto-export, the Claude
plugin, the MCP server, the HTTP API, the raw key-value store (`bd kv`), leases
and `bd heartbeat`, `bd set-state`, and `bd label propagate`.

## Shaping: one durable spec before the slices

The procedure is the `flow-shape` skill. What it leaves out:

- **The spec's home is its outcome epic's `design`.** A spec whose audience
  or lifetime is wider than the outcome (a product spec the client reads, a
  runsheet) is a committed document under `docs/**`, named by the epic's
  `spec-id`; it never belongs in `contracts/`, the reusable doctrine set.
- **`## Journeys`** is the heading a full pass checklist reads, and no
  other: `- <id>: <what to do and what to see>`, with `<id>` in lower-case
  letters, digits and hyphens; the id is the item's stable name across
  passes.
- **`## Standing decisions`** is required, with the five fields `flow-shape`
  names. After approval only its ask list waits.
- **Approval** attaches to the written spec and gates building on it, never
  merging the spec text; it is a comment on the epic
  (`bd comment <epic> "director: approved"`).

## The selected outcome (focus)

The rule is `PLAN-11`. The epic is the spec's outcome, created by `flow-shape`
and carrying the spec's integrated acceptance.

**Existing beads at adoption.** Bringing an existing workspace under this
loop selects no focus: the director's first selection does.

## Engagement epics

Work for a client sits under one tree, set by `flow-engage` at kickoff:

- **The engagement epic** is the top: the engagement page is its design.
  Every epic below is its child.
- **A Handover epic** from day one holds the `ADOPTION.md` "Handover packet"
  items as beads, so none is a loose end on the last day.
- **Outcome epics** sit beside it, one per outcome, and the focus label goes
  on one of them.
- **A "Next engagement: do not build" epic** holds the work the engagement
  put out of scope, held off the frontier with `bd defer`, so it is kept and
  never picked up.

The client's prerequisites (tenant admin, billing owner, DNS, vendor
accounts) are `human` beads opened at kickoff, so go-live never waits on one
nobody listed.

## Execution under the selection

Order is `PLAN-12`. `bd ready --parent <focus> --exclude-type epic` serves the
descendants, since an epic is not takeable work.

**The spec stays true** (`WF-05`). A build that must differ from its epic's
spec changes the spec in the same branch: a difference a revert undoes is
built to the recommendation and recorded as a decided comment on the epic; an
ask-list item or a scope cut goes to the director first as a `human` decision
bead, and the build follows the spec until the word comes. Review reads the
spec beside the diff, so a contradiction is fixed in the code or the spec and
never lands silently; a ruling a commit cites is settled by a decided comment
on the epic (§"Decision records"). This is judgement, not tracing: no clause
numbering, no checker.

## Completion is demonstrated, not counted

The rule and the close command are `PLAN-13`. Why the epic closes by hand:
`PLAN-07` governs a child's close, which rides that child's finish. The epic
is not a child, so its close is a deliberate act after the integrated
acceptance is demonstrated, and a count of closed children never authorizes
it. bd itself refuses the close while any child is open.

**The demonstration is a map, not a re-run.** The final acceptance task ties
each scenario of the integrated acceptance to the test that proves it in the
merged tree (file, test name, tier) and writes a test for each scenario none
proves; a map with no gap adds nothing to merge, and the epic closes on the
sha whose tree carries the passes.

**A final acceptance task closes only when its acceptance holds as
written.** A part that did not happen (a gate that never ran on a real
adopter, a scenario proven on a fixture where the acceptance names the real
one) keeps it open, or it closes as failed (`bd close <id> -r "failed:
<what did not hold>; follow-up <id>"`) with the follow-up bead that delivers
the rest. A close reason that claims less than the acceptance is a failed
close, and `flow-close` reads each one against its acceptance.

**Why `PLAN-04` rewrites whole.** Rewriting a bead's body costs one planning
pass; an addendum patched onto it costs every future session that reads it.
