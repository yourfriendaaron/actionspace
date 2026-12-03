---
name: flow-build
description: "Fifth stage of the flow, and the owner of a bare 'go'. Builds one ready bead into a tested local commit on its own task branch: it syncs, reads the focus epic's frontier, cuts a worktree, claims the bead, dispatches builders with prompts that name the governing rule ids, contract paths, exact files and a provable done-means, then tests and fixes until green or three failed attempts. Run it on 'go', after flow-slice, and when flow-ship or flow-verify sends work back. Never skipped for a change to the tree."
---

# flow-build

Turn the top ready bead into a committed, green task branch. Bead fields are in
`contracts/guides/plan-tracking.md`.

## Skip when

Never for a change to the tree. A production action or a decision has no
build: go to `flow-close`.

## The short path

A question about what could be done is answered with a recommendation, and
building waits for "do it". A small bead the director named skips steps 2,
5 and 6 and in step 3 reads only the bead; its rules are its `Rules:` note.
A bare "do X" stages and waits, unless "ship it" came earlier this
conversation. "Do X and ship it" in one message lands that bead alone once
green; work already staged still waits.

## Steps

1. **Sync.** `bd sync`; a claim whose branch is gone follows
   `flow-close` "Stranded claims".
2. **Read the focus.** `bd list --all --label focus -n 0`. With no focus,
   take only a ready `P0` or the item the director named; otherwise say an
   outcome needs selecting, and stop. Two foci, or one on a closed
   root: report it and take nothing.
3. **Read the frontier.**
   `bd ready --parent <focus> --plain --exclude-type epic`, after any ready
   `P0` or named item. Read the epic's spec, Standing decisions and
   acceptance, then the bead: its acceptance and notes bind, its design is
   one route. Nothing ready: `bd ready --parent <focus> --explain`, say
   what holds the frontier, and stop.
4. **Place, claim, then cut.** In a repository that places work
   requests before a bead opens, a bead that is no child of placed work and
   whose first note records no placement, such as one another session filed
   here, is placed first; nothing is claimed or promised to its asker before
   that note. Then `bd update <id> -a <name> -s in_progress`, then
   `git worktree add <root>/<name> -b <name> && pnpm install`, where `<root>` is
   `.claude/worktrees` under Claude Code and `.worktrees` under any other harness,
   cut from `batch` when it holds
   work `main` lacks, such as a prerequisite closed `staged …`.
5. **Route.** From the bead's notes and the routing index
   (`.actionspace/contract-index.md`, written by `pnpm run -s routing`) take
   each touched file's governing contract and read its checked and binding
   rules (`contracts/README.md` "Binding and advice").
   A new app or capability follows the `new-app` or `capability` skill.
   Names in code, tests and prompts are glossary terms
   (`contracts/glossary.md`, `doctrine-local/glossary.md`); a missing one is
   added to the local glossary and listed under Decided, unless it
   redefines a core term or becomes a capability name, a scope or an app
   identifier: those wait for the director (`flow-shape` "Terms").
6. **Dispatch.** Past two builders, take ready beads whose file lists do
   not overlap. Each dispatch names its model tier: the strongest for
   judgment, a cheaper one for a complete one-or-two-file bead, one tier
   up after a second failed fix.
   Every prompt points (ids, paths, where the bead fits), never pastes
   session history, and carries:
   - the rule ids and contract paths that govern the files it touches;
   - the exact files it owns;
   - a done-means proven by `pnpm lint`, `pnpm test` and a named command;
   - the test bar: a test fails when its behaviour breaks and survives a
     refactor; its expected value comes from the spec or a literal, never
     the code under test; no test-only export; it extends the nearest test
     before adding one, names the bug it catches, pins nothing that changes
     on its own and waits for a condition, never for time;
   - its reply: done, done with concerns, needs context or blocked, with
     commit ids, a one-line test summary and concerns, and no report file;
   - that it starts no subagent and no reviewer of its own;
   - the order never to return while anything it started still runs (`WF-28`);
   - the harness lines: read at most 300 lines at once, never re-reading a
     file it has not edited; edit with Edit or Write after one Read, never a
     python heredoc; one plain command per call with literal paths, run
     from the worktree root: no `git -C`, no `cd ... &&` chain, no pipe or
     redirect on git, no `export X=$(...)`; wait with the harness's monitor, never `sleep`
     or a polled `tail`; never `git stash`, which every worktree shares: set
     work aside with a WIP commit; an act the classifier refuses goes back
     to the orchestrator.

   A prompt missing one is not sent. Needs context gets the missing
   pointer and a resend; blocked or a concern is read before step 9.
7. **Decide, and keep the spec true.** A choice a revert undoes is the
   agent's: take the option that delivers the spec's journeys, log it,
   `bd comment <epic> "Decided: X, because Y"`, and change the spec in the
   same branch when the build differs from it. Removing, disabling or
   locking down something the spec asks for is a scope cut: that, and an
   ask-list act, is a `human` bead with a recommendation, and the build
   follows the spec until the word comes.
8. **Sort each discovery.** Needed by the change, a defect in its own
   work, a breach of rules it enforces, a tool failure it hit: fix it
   here, whatever its size or age; else, below the ship floor:
   `bd note <epic> "parking: <line>"`, no bead. Above it (a security or data defect, a broken journey): a bead
   under the epic, named first in the handoff.
9. **Test and fix.** While iterating,
   `pnpm exec vitest related <changed files> --run`. At the final tree, once
   `pnpm lint` and `pnpm test` (`pnpm test:live` when it touches the database), a heavy suite
   with only the specs the slice touches. Red: fix, repeat. After two
   failed fixes to one failure, name the assumption both relied on and
   check it; after three, note what was tried; take the next ready bead.
   Then stop what they started (`WF-28`).
10. **Commit** on the task branch; never push it. Then `bd note <id> "tests: <passed>"`.
11. **Hand off** as the session brief's handoff says, any bead left red
    under `Decided`.

## Next

A change with new behaviour goes to `flow-review`; a small clear one goes
straight to `flow-ship`, where its bead closes.
Work that answers an adopter's ask (its first note names the asker's
terminal) runs `flow-ship`'s Candidate before Stage.
