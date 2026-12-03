---
name: flow-ship
description: "Eighth stage of the flow. Stage, without being asked, after flow-review, or flow-build when small and clear: finished task branches merge into the local landing branch once lint and tests pass. Ship, on the director's 'ship it' or /flow-ship: push a branch, open a pull request to main with gh pr create, merge it when the required ci check is green; nothing deploys. Deploy, only on the director's 'deploy it': what main holds deploys, then the readback and smoke run. Skipped when the work does not change the tree."
---

# flow-ship

A candidate, then three acts: stage, ship, deploy. A candidate needs no
word; ship waits for the director's "ship it" (any message asking to push
the staged work; invoking `/flow-ship` is one), deploy for "deploy it".

## Skip when

The bead's work is not a change to the tree (a production action, a
decision): go to `flow-close`.

## Candidate

When the work answers an adopter's ask (its bead's first note names the
asker's terminal and the numbered behaviours), as soon as the task branch's
build and tests are green, while `flow-review` and any audit run. The packs
go only to the asker's terminal: that is a reply to a peer on the job, and
sending them anywhere else is publishing.

1. Look for the asker with the session messaging tool (this machine's own
   instructions say which and how). When no agent is at the asker's
   terminal, note on the bead
   "no candidate ran: at <time> the tool showed <the asker's row, or no row>"
   and go to Stage.
2. `node scripts/canary.mjs --keep` on the committed branch. Only a passing
   run ends `canary: kept <dir>, packs in <dir>/packs`, the packs beside
   their `SHA256SUMS`; a failed one names
   its tier and goes back to `flow-build`. Each pack is stamped and named
   `<package>-0.0.0-g<short commit>.tgz`, so candidates never share a file
   name beside the asker's terminal.
3. Send the folder whole: on this machine `cp -r <dir>/packs <folder>`; on
   another, `rsync -rP <dir>/packs/ <target>:<folder>/`, where `<folder>` is
   `/tmp/actionspace-candidate-<short commit>`, one per candidate, which
   the system clears so no machine keeps old packs. Then one message to the
   asker's terminal, by the name the tool gives it:
   "candidate <commit> for <bead id>: packs and SHA256SUMS in <folder>; sha256: <the SHA256SUMS lines>; change files: <slugs>; differences: <each, numbered>; run adopt's Candidate packs and reply once".
   The change files are the `packages/contracts/upgrade/changes/` files the
   branch adds against `origin/main`
   (`git diff --name-only --diff-filter=A origin/main...HEAD -- packages/contracts/upgrade/changes/`). The differences are every way the shipped piece differs
   from the listed behaviours: each deliberate difference with its reason,
   each hook the asker's tests cannot reach unchanged, and every behaviour
   the package adds (closing on Escape with focus inside is one).
   Then `rm -rf <dir>`: the folder holds the packs, and a new candidate
   rebuilds its own.
4. A reply counts only from the asker's terminal, naming this candidate's
   commit and "sha256 ok"; its "not covered" numbers are behaviours this
   candidate is not proven on. With no reply, ping once; with still none,
   the merge waits for the director's word, or for the asker's session to
   go (step 1).
5. A gap in the reply, a "change the package" against a difference, or a
   review or audit fix that changes a listed behaviour, is fixed (or named
   back as a deliberate difference, with its reason) and goes out again
   from step 2 as a new candidate. A fix that changes no listed behaviour
   sends none.

## Stage

Without being asked, whenever a task is finished.

1. Its `pnpm lint` and `pnpm test` pass in its worktree (`pnpm test:live`
   too when it touches the database), review findings are answered, and
   work that answers an adopter's ask has the asker's "holds" on its last
   candidate, the bead's "no candidate ran" note, or, for an asker that
   stayed silent after the ping, the director's word.
2. Merge the task branch into the local landing branch (`batch` where the
   repo names one, else the default branch), unpushed:
   `git switch <landing> && git merge --no-ff <branch>`. Re-run lint and
   tests there; a failure goes back to `flow-build`.
3. Close the bead, reason `staged <sha>`. One line to the director: what is
   staged, and that "ship it" pushes it.

## Ship

On "ship it"; once given in a conversation it covers each later landing in
it. Ship each landing as soon as it is staged and green: finished work never
waits for other work still in flight, which the next ship carries. Wall time
counts, not the number of releases.

1. `git fetch origin && git merge --no-edit origin/main`, so the pull request
   starts level with `main`; then `git push origin <landing>` and
   `gh pr create --base main --head <landing> --fill --body "<evidence and what a revert would not undo, or none>"`.
   The landing branch tracks `origin/main`
   (`git branch --set-upstream-to=origin/main <landing>`), not its pushed
   copy, which the merge deletes: its ahead count is the unshipped work.
2. `gh pr merge --auto --merge <landing>` merges it when the required `ci` check is
   green. Watch `gh pr checks`; fix a red `ci` on the branch. No admin
   merge, no force-push. Once it merges, `git fetch origin && git merge
   --ff-only origin/main` on the landing branch, so it carries the merge
   commit and is not left behind `main`.
3. Where the range breaks what publishing promises, run the `release` skill
   first, where the harness has one.

## Deploy

Only on "deploy it", for this work alone.

1. **The range.** The deploy carries what `main` holds; unshipped work is
   not in it: say so. Name the landings, migrations and scope changes since
   the last deploy, and the way back: the sha to revert to, whether each
   migration reverses, what a revert does not undo. Diff required secret
   names against those bound on the host; a missing one stops the deploy.
2. **Deploy.** Start the deploy workflow; a refusal follows
   `contracts/guides/agent-environment.md` "When the harness refuses".
3. **Read back and smoke** (`contracts/guides/environments.md` "Production
   verification"): configuration, migrate log, added scopes, jobs against
   their app, each job's first run. A reachable URL or green workflow is no
   readback. A difference is a bead with its evidence and one
   recommendation (revert, fix forward or accept) under Needs you.

## Next

`flow-close`; `flow-verify` only on the director's word; `flow-build` when a
merge or check sends work back.
