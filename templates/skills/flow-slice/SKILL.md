---
name: flow-slice
description: "Fourth stage of the flow. Cuts an approved spec into ready beads under its one outcome epic: a child per coherent slice with acceptance a named command proves, its exclusions, the files it touches and the rule ids and contract paths that govern it, plus a final acceptance task, with blocking edges only for hard prerequisites. Run it once the director has approved the spec. Skipped when the work fits in one bead."
---

# flow-slice

Turn an approved spec into beads any session can take. This is the one stage
that creates beads in number. Bead fields and the priority rubric are in
`contracts/guides/plan-tracking.md`.

## Skip when

- The work is one branch and one landing: record one bead with its
  acceptance and go to `flow-build`.
- The goal is substantial and has no approved spec: go to `flow-shape`.

## Steps

1. Read the spec whole, then `bd children <epic>`, `bd list` and the tree:
   slices cover only what does not exist. `bd search "<keywords>"` before
   every create; an open bead that covers a slice is reused.
2. Fix the checkpoint: the nearest observable outcome the spec names. Slice
   to it and no further.
3. Cut a child per coherent slice, thinnest end-to-end path first. One child
   is one branch and one landing, composed in one command:

   ```sh
   bd create "<slice>" --type task --parent <epic> --no-inherit-labels \
     --priority <n> --description "<what, and how it serves the outcome>" \
     --acceptance "<the command or observation that proves it>" \
     --notes "Touches: <files>. Overlaps: <sibling ids>. Rules: <rule ids>. Contracts: <paths>. Interfaces: <each name and signature shared with a sibling, or none>." \
     --design-file - <<'EOF'
   <at most ten steps: one possible route, not a requirement>

   ## Not in this slice
   <what a builder might assume is included and is not>
   EOF
   ```

   A prefactor that makes the change easy is cut first. A mechanical change
   that fans across the tree (a rename, a retyped shared symbol) is one
   child the whole-tree check proves, not a vertical slice. Setup and docs
   go in the child that needs them.
   Acceptance never reads "works". `Rules` names the checked and binding
   rules that govern the slice (`contracts/README.md` "Binding and advice").
   Titles, descriptions and acceptance use the terms of
   `contracts/glossary.md` and `doctrine-local/glossary.md`, never a synonym
   a builder would then code.
4. Decide here how each child closes; closing reads the label and judges
   nothing. Read each line of the acceptance:
   - `-l pass` when a line is something only a real browser or a real client
     against the local real stack shows (a screen's behaviour, a real
     sign-in, a real MCP or OAuth client) and no
     named command in the check tiers proves it;
   - `-l live` when only production can show it (a production host,
     production data, a third party's production side);
   - otherwise neither, and the child closes when its branch is staged.

   A labelled child waits `unverified` from staging until its pass is
   recorded. Cut the part a command proves as its own unlabelled child.
5. Add the final acceptance task: a child whose acceptance is the epic's
   integrated acceptance, with `--deps blocked-by:<id>` on every child it
   needs. Its work maps each scenario to the test that proves it in the
   landed tree, writes a test for any scenario none proves, and runs the
   whole-tree audit before the epic's first push: parallel finders by
   area (security, failure and retry paths, spend, concurrency, and divergence:
   this epic's code against the specs and decided comments of earlier
   epics on the same paths), a skeptic
   per suspect, each confirmed finding fixed with a test unless the
   fix changes cost or user experience.
6. Blocking edges are for hard prerequisites only, never preferred order.
   Never give a bead `--parent` and `--deps blocked-by:` to the same target.
   A doctrine child that states behaviour other children build stages with
   them: its notes say so. It blocks each child whose code cites a rule id
   it adds, since `cite()` refuses an id no contract defines; otherwise it
   carries no blocking edge.
7. A child whose work is an act on the spec's ask list is deferred with a
   release line: the word that releases it. A choice inside a slice that a
   revert undoes is made here, toward the option that delivers the spec's
   journeys, and listed under Decided. A `human` bead is cut only for an
   ask-list item, a scope cut or an outside action, and the slice that
   waits on it is blocked by it (`--deps blocked-by:<its id>`). Work that
   waits on an outside action (an IT change, a third party's approval) is
   two beads: the code child, closing at staging like any other, and a
   deferred `human` bead for the action, blocking what needs it and closing
   on the director's word that it is done. A code bead is never held
   open for a reason that is not code.
8. More than about eight children means the checkpoint is too far or the
   slices too thin: re-cut. A split never drops a gate, an approval or a
   security control.
9. Verify: `bd lint` is clean; no bead restates a contract or the
   destination; no secret, credential or client content is in one. Then
   the readiness check, since `flow-build`'s builders know only the bead: a
   subagent with no conversation reads each child (acceptance, notes,
   design, Not in this slice) and lists what a builder would still have to
   decide; each gap goes into its bead before the handoff. Every spec
   scenario and Standing decision names the child or the acceptance task
   that proves it, and no bead says "TBD" or "handle edge cases".
10. **Hand off.** One line per child in `bd ready` order:
    `title · acceptance · prerequisite`. Then the session brief's
    handoff.

## Next

With the outcome epic selected, or a child named by the director, go to
`flow-build`.
