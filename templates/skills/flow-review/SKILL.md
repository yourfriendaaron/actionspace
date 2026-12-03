---
name: flow-review
description: "Sixth stage of the flow. Reviews a finished task branch once against three things only: the outcome epic's spec, the bead's acceptance and the binding list in contracts/README.md. Anything else is not a finding. Each finding is a bead comment citing a spec line or a binding rule; settled findings stay settled, and opinions are capped at three while security and data findings never are. One pass that reports and stops. Run it after flow-build on a change with new behaviour. Skipped for a small clear change."
---

# flow-review

One pass over the finished change. It reports and stops; it does not loop
until clean.

## Skip when

A small clear change with no new behaviour: `flow-build` goes straight to
`flow-ship`.

## Steps

1. **Use a fresh reviewer.** Where the harness allows, run the pass as an
   agent that did not write the change, given the worktree, the bead and
   these steps. It is read-only on the worktree (`git show`, `git diff`;
   another revision is checked out in a separate directory) and starts no
   reviewer of its own.
2. **Read the change beside its measure.** `git diff origin/main...HEAD`,
   the epic's spec with
   its Standing decisions, the bead's acceptance, and the comments already
   on the bead and the epic. A line the diff did not change is judged only
   where the change newly exposes it.
3. **Judge three things, and nothing else is a finding:**
   - **The spec.** Does the built behaviour contradict it? A difference a
     revert undoes, logged as a decided comment and written into the spec,
     is settled. A scope cut or an ask-list act with no word from the
     director is a finding. Each changed screen is compared against the
     approved prototype screenshots the spec cites: a departure from them is a
     finding against the spec.
   - **The bead's acceptance.** Does the named command or observation prove
     it?
   - **The binding list** (`contracts/README.md` "Binding and advice"), for
     the paths the change touches. A rule a check enforces is the check's
     to judge, except the parts it misses: read the source header of each
     check covering the touched paths (`.actionspace/enforcement.md`, which
     `pnpm run build` writes, names each with its ids) and judge what the
     header lists as missed for those paths too, with
     `contracts/guides/enforcement.md` "What no check holds". A rule marked
     advice is never a finding.
4. **A cited ruling.** A ruling a commit cites is settled when a decided
   comment on the epic records it. It needs a decision record only when it
   is hard to reverse, surprising without context and a real trade-off, all
   three, and the director's word only when it is on the ask list.
5. **Leave what is settled.** A finding already answered on the bead or the
   epic, or decided under Standing decisions, is not raised again without
   new evidence.
6. **Report.** Each finding is one bead comment: the file and line with the
   line's own text quoted, and the spec line, acceptance line or binding
   rule id it breaks. A finding that cannot quote its line, or has none of
   the three behind it, is an opinion: at most three in a pass.
   Security and data findings are never capped. No secret, credential or
   client content is quoted. A defect seen outside the three measures, in
   code the change did not touch, is one parking line
   (`bd note <epic> "parking: <line>"`), or a bead when it is a security or
   data defect or a broken journey; it is never a finding. Then stop.
7. **The builder answers.** A finding is fixed in a local commit, in the
   worktree `git worktree add <root>/<branch> <branch>` restores when it was pruned
   (`<root>`: `.claude/worktrees` under Claude Code, `.worktrees` under any other harness)
   it. One whose
   fix is a scope cut or an ask-list act is a `human` bead with a
   recommendation. An opinion is the builder's call. Rerun only the tests
   the fix touches. No second pass.
8. **Hand off** as the session brief's handoff says. `Decided`: each
   finding and what was done (fixed, declined with the reason, or a `human`
   bead), one line each.

## Next

`flow-ship`. `flow-verify` runs only on the director's word.
